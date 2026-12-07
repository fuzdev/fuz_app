/**
 * API token query functions for token CRUD and validation.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { QueryDeps } from '../db/query_deps.ts';
import { assert_row } from '../db/assert_row.ts';
import { columns_sql, iso8601_timestamp_expr, omit_columns } from '../db/sql_columns.ts';
import type { ApiToken } from './account_schema.ts';
import { hash_api_token } from './api_token.ts';
import { EXPIRES_IN_MS_SQL } from './credential_deadline.ts';
import { type TokenScope, parse_stored_token_scope, serialize_token_scope } from './token_scope.ts';

/**
 * A live `api_token` row as `query_validate_api_token` returns it: the stored
 * `scope` document already parsed, so a caller holds the narrowing the
 * credential was minted with and never decides what an unreadable one means.
 * The Rust twin's `ApiTokenRow` carries the parsed scope the same way.
 */
export type ValidatedApiToken = Omit<ApiToken, 'scope'> & {
	scope: TokenScope;
	/**
	 * Milliseconds until the token expires — `expires_at - NOW()`, measured on
	 * the database clock in the statement that found it live
	 * (`EXPIRES_IN_MS_SQL`); `null` for an eternal token. The Rust twin's
	 * `ApiTokenRow.expires_in`.
	 */
	expires_in_ms: number | null;
};

/** Extended deps for `query_validate_api_token` which needs a logger. */
export interface ApiTokenQueryDeps extends QueryDeps {
	log: Logger;
}

/**
 * The full `api_token` column set, named explicitly so a row read fails loud
 * on schema drift (see `ACCOUNT_COLUMNS` in `auth/account_queries.ts` for the
 * outage class; the Rust twin names columns at every token site). Keep in
 * sync with `ApiToken` and the migration chain's end state.
 */
export const API_TOKEN_COLUMNS = [
	'id',
	'account_id',
	'name',
	'token_hash',
	'expires_at',
	'last_used_at',
	'last_used_ip',
	'created_at',
	'scope'
] as const satisfies ReadonlyArray<keyof ApiToken>;

/**
 * `API_TOKEN_COLUMNS` minus `token_hash` — the client-safe listing
 * projection, derived so a new column can't land on the wire un-reviewed
 * while the hash stays off it by construction.
 */
const API_TOKEN_CLIENT_COLUMNS = omit_columns(API_TOKEN_COLUMNS, 'token_hash');

/** The `api_token` timestamp override; every read here is on the bare table. */
const api_token_expr = iso8601_timestamp_expr(API_TOKEN_COLUMNS, [
	'expires_at',
	'last_used_at',
	'created_at'
])('');

/**
 * The `WHERE` fragment that makes an `api_token` row **live**: not expired (an
 * eternal token has no expiry).
 *
 * One definition for every query that decides whether a token authenticates —
 * the resolve path's `query_validate_api_token` and the re-check's
 * `query_api_token_live_account` — so a condition added to one is added to
 * both, and the re-check can never admit a token resolution would refuse. A
 * new liveness condition (a `revoked_at`, a `disabled` flag) goes here. The
 * twin of the Rust spine's `API_TOKEN_IS_LIVE`.
 */
const API_TOKEN_IS_LIVE = '(expires_at IS NULL OR expires_at > NOW())';

/**
 * Store a new API token (the hash, not the raw token).
 *
 * @param deps - query dependencies
 * @param id - the public token id (e.g. `tok_abC0_d-3xyzA`)
 * @param account_id - the owning account
 * @param name - human-readable name
 * @param token_hash - blake3 hash of the raw token
 * @param scope - the token's authority narrowing, stored as `jsonb`
 * @param expires_at - optional expiration
 * @returns the stored token record
 * @mutates `api_token` table - inserts the new row keyed by `id`
 */
export const query_create_api_token = async (
	deps: QueryDeps,
	id: string,
	account_id: string,
	name: string,
	token_hash: string,
	scope: TokenScope,
	expires_at?: Date | null
): Promise<ApiToken> => {
	const row = await deps.db.query_one<ApiToken>(
		`INSERT INTO api_token (id, account_id, name, token_hash, scope, expires_at)
		 VALUES ($1, $2, $3, $4, $5::jsonb, $6)
		 RETURNING ${columns_sql(API_TOKEN_COLUMNS, api_token_expr)}`,
		[
			id,
			account_id,
			name,
			token_hash,
			serialize_token_scope(scope),
			expires_at?.toISOString() ?? null
		]
	);
	return assert_row(row, 'INSERT INTO api_token');
};

/**
 * Validate a raw API token and return the token record with its scope parsed.
 *
 * Hashes the token with blake3, looks up the hash, and checks
 * expiration, reading how long the token has left on the database clock in
 * the same statement. A row whose stored scope is unreadable is refused like an
 * unknown hash. Records no use: the caller touches the token
 * (`query_api_token_touch`) once it has also found the account live, so a
 * token on a tombstoned account records none — the Rust twin's order.
 *
 * @param deps - query dependencies with logger
 * @param raw_token - the raw API token from the Authorization header
 * @returns the token record with its parsed scope if valid, or `undefined`
 */
export const query_validate_api_token = async (
	deps: ApiTokenQueryDeps,
	raw_token: string
): Promise<ValidatedApiToken | undefined> => {
	const token_hash = hash_api_token(raw_token);
	const row = await deps.db.query_one<ApiToken & { expires_in_ms: number | null }>(
		`SELECT ${columns_sql(API_TOKEN_COLUMNS, api_token_expr)}, ${EXPIRES_IN_MS_SQL} AS expires_in_ms
		 FROM api_token
		 WHERE token_hash = $1
		   AND ${API_TOKEN_IS_LIVE}`,
		[token_hash]
	);
	if (!row) return undefined;

	// **Fail-closed on an unreadable scope**: refuse the credential, the same
	// outcome as an unknown token hash. The scope *is* the gate here, so a parse
	// failure must not fall through to full authority — that would hand a
	// narrowed token everything precisely when something is already wrong.
	const scope = parse_stored_token_scope(row.scope);
	if (scope === null) {
		deps.log.warn(`api_token.scope is unreadable for ${row.id}; refusing the credential`);
		return undefined;
	}

	return { ...row, scope };
};

/**
 * Record a use of an API token: `last_used_at` now, `last_used_ip` the
 * client's address (`null` when none resolved). The bearer leg runs it
 * fire-and-forget once the token has authenticated. Twin of the Rust
 * `fuz_auth::query_api_token_touch`.
 *
 * @param deps - query dependencies
 * @param id - the public token id
 * @param ip - the client IP address
 * @mutates `api_token` row - sets `last_used_at` and `last_used_ip`
 */
export const query_api_token_touch = async (
	deps: QueryDeps,
	id: string,
	ip: string | undefined
): Promise<void> => {
	await deps.db.query(
		`UPDATE api_token SET last_used_at = NOW(), last_used_ip = $1 WHERE id = $2`,
		[ip ?? null, id]
	);
};

/**
 * Look up the owning account of a live API token — one that still exists and
 * has not expired — by its public id.
 *
 * The by-id counterpart of `query_validate_api_token`, for re-checking a token
 * that already authenticated (`revalidate_resolved_auth`): no hash, no scope
 * decode, and no touch of `last_used_at` / `last_used_ip` — a re-check is not
 * a use. "Live" is the same predicate in both (`API_TOKEN_IS_LIVE`). The scope
 * document is not re-read: the resolved credential carries the scope it was
 * admitted with, and nothing rewrites the column after the mint.
 *
 * @param deps - query dependencies
 * @param id - the public token id (e.g. `tok_abC0_d-3xyzA`)
 * @returns the owning account id, or `undefined` when the token is gone or expired
 */
export const query_api_token_live_account = async (
	deps: QueryDeps,
	id: string
): Promise<string | undefined> => {
	const row = await deps.db.query_one<{ account_id: string }>(
		`SELECT account_id FROM api_token WHERE id = $1 AND ${API_TOKEN_IS_LIVE}`,
		[id]
	);
	return row?.account_id;
};

/**
 * Revoke all tokens for an account.
 *
 * Locks its rows in id order before it deletes them (`ORDER BY id FOR
 * UPDATE`), as the cap's eviction (`query_api_token_enforce_limit`) does, so
 * the two reaching the same rows wait one on the other instead of
 * deadlocking in the opposite orders their plans would otherwise walk. Twin
 * of the Rust `fuz_auth::query_revoke_all_api_tokens_for_account`.
 *
 * @param deps - query dependencies
 * @param account_id - the account whose tokens to revoke
 * @returns the number of tokens revoked
 * @mutates `api_token` table - deletes every row for `account_id`
 */
export const query_revoke_all_api_tokens_for_account = async (
	deps: QueryDeps,
	account_id: string
): Promise<number> => {
	const rows = await deps.db.query<{ id: string }>(
		`DELETE FROM api_token
		 WHERE id IN (SELECT id FROM api_token WHERE account_id = $1 ORDER BY id FOR UPDATE)
		 RETURNING id`,
		[account_id]
	);
	return rows.length;
};

/**
 * Revoke a token only if it belongs to the specified account.
 *
 * Prevents cross-account token revocation.
 *
 * @param deps - query dependencies
 * @param id - the public token id
 * @param account_id - the account that must own the token
 * @returns `true` if a token was revoked, `false` if not found or wrong account
 * @mutates `api_token` table - deletes the row when account ownership matches
 */
export const query_revoke_api_token_for_account = async (
	deps: QueryDeps,
	id: string,
	account_id: string
): Promise<boolean> => {
	const rows = await deps.db.query<{ id: string }>(
		`DELETE FROM api_token WHERE id = $1 AND account_id = $2 RETURNING id`,
		[id, account_id]
	);
	return rows.length > 0;
};

/**
 * List all tokens for an account, newest first — `API_TOKEN_CLIENT_COLUMNS`,
 * so `token_hash` never rides the listing.
 */
export const query_api_token_list_for_account = async (
	deps: QueryDeps,
	account_id: string
): Promise<Array<Omit<ApiToken, 'token_hash'>>> => {
	return deps.db.query<Omit<ApiToken, 'token_hash'>>(
		`SELECT ${columns_sql(API_TOKEN_CLIENT_COLUMNS, api_token_expr)}
		 FROM api_token WHERE account_id = $1 ORDER BY api_token.created_at DESC, api_token.id DESC`,
		[account_id]
	);
};

/**
 * Enforce a per-account token limit by evicting the oldest tokens, never the
 * one just minted.
 *
 * `keep_id` is the minted token, excluded from the eviction candidates: the
 * cap keeps it and the newest `max_tokens - 1` others. Excluding it by id
 * rather than trusting the order matters because `created_at` defaults to
 * `NOW()`, the transaction's start: a mint whose transaction began before
 * another's but took the account lock after it carries the older timestamp,
 * and newest-first ordering alone could evict the row it is about to answer
 * with. A `max_tokens` below 1 keeps `keep_id` alone (`create_account_actions`
 * refuses one at construction).
 *
 * Race safety: this function must run inside a transaction alongside the
 * INSERT that created the new token. The caller (the `account_token_create`
 * RPC handler) runs under the dispatcher's transaction path because the
 * spec declares `side_effects: true`, making one creator's INSERT +
 * enforce_limit pair atomic. That does **not** serialize concurrent creators:
 * under Read Committed, two transactions can't see each other's uncommitted
 * token row, so each would evict against a stale count and both commit above
 * `max_tokens`. The handler serializes them first, taking the account row
 * `FOR NO KEY UPDATE` (`query_account_lock_live`) — see the matching note on
 * `query_session_enforce_limit`.
 *
 * Among the others, ordering carries the same `id DESC` stability
 * tie-breaker as `query_session_enforce_limit` — deterministic survivors
 * under a `created_at` tie. The victims are locked in id order before the
 * delete, as the revoke-all (`query_revoke_all_api_tokens_for_account`)
 * locks its rows.
 *
 * Deleting a token row does not end the connections it opened, so the
 * returned ids are what the caller closes once the transaction commits
 * (`queue_connection_close` with a `token` target) — `account_token_create`
 * does.
 *
 * @param deps - query dependencies (must be transaction-scoped)
 * @param account_id - the account to enforce the limit for
 * @param keep_id - the public id of the token just minted, never evicted
 * @param max_tokens - maximum number of tokens to keep, `keep_id` included
 * @returns the evicted tokens' ids, empty when nothing was evicted
 * @mutates `api_token` table - deletes the oldest rows past the cap, never `keep_id`
 */
export const query_api_token_enforce_limit = async (
	deps: QueryDeps,
	account_id: string,
	keep_id: string,
	max_tokens: number
): Promise<Array<string>> => {
	const rows = await deps.db.query<{ id: string }>(
		`DELETE FROM api_token
		 WHERE id IN (
		   SELECT id FROM api_token
		   WHERE id IN (
		     SELECT id FROM api_token
		     WHERE account_id = $1 AND id <> $2
		     ORDER BY created_at DESC, id DESC
		     OFFSET $3
		   )
		   ORDER BY id
		   FOR UPDATE
		 ) RETURNING id`,
		// the others kept beside `keep_id`
		[account_id, keep_id, Math.max(max_tokens - 1, 0)]
	);
	return rows.map((row) => row.id);
};
