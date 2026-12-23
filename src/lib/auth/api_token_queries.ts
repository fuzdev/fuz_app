/**
 * API token queries, over rows that hold the token's blake3 hash and never the raw token.
 *
 * Deleting a token doesn't end the connections it opened. The caller closes them once the
 * transaction commits (`queue_connection_close`).
 *
 * Nothing sweeps expired tokens. One stays listed, and counts toward the cap, until it is
 * revoked or evicted, or its account is purged.
 *
 * Twin of the Rust `fuz_auth/src/api_token_queries.rs`.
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

/** A live `api_token` row with its stored `scope` parsed. */
export type ValidatedApiToken = Omit<ApiToken, 'scope'> & {
	scope: TokenScope;
	/**
	 * Milliseconds until the token expires, measured on the database clock by the query that
	 * found it live. `null` for a token that never expires.
	 */
	expires_in_ms: number | null;
};

export interface ApiTokenQueryDeps extends QueryDeps {
	log: Logger;
}

/**
 * The full `api_token` column set. Named columns make a read fail loud on schema drift.
 * Keep in sync with `ApiToken` and the migrations.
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
 * What the token list reads: every column but the hash. A column added to
 * `API_TOKEN_COLUMNS` is read here too.
 */
const API_TOKEN_CLIENT_COLUMNS = omit_columns(API_TOKEN_COLUMNS, 'token_hash');

/** The `api_token` timestamp override; every read here is on the bare table. */
const api_token_expr = iso8601_timestamp_expr(API_TOKEN_COLUMNS, [
	'expires_at',
	'last_used_at',
	'created_at'
])('');

/**
 * The `WHERE` fragment for a live `api_token` row: one not expired, or that never
 * expires. `query_validate_api_token` and `query_api_token_live_account` share it, so put
 * a new condition on a token's liveness here.
 */
const API_TOKEN_IS_LIVE = '(expires_at IS NULL OR expires_at > NOW())';

/**
 * Store a new API token. Pass the `id` and `token_hash` of one `generate_api_token`.
 *
 * First lock the account row in the same transaction, and store nothing when that answers
 * `false` (`query_account_lock_live`). A token stored for a tombstoned account would work
 * once the account is undeleted.
 *
 * Run `query_api_token_enforce_limit` after it, in the same transaction, to hold a
 * per-account cap. This checks none.
 *
 * @param expires_at - absent or `null` for a token that never expires
 * @throws Error when the scope's document is too large to store (`serialize_token_scope`)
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
 * Look up a raw API token, its `scope` parsed. `undefined` when it is unknown or expired,
 * or when its stored scope is unreadable, which is also logged as a warning.
 *
 * It doesn't check that the account is live, and records no use. The caller checks the
 * account, then records the use (`query_api_token_touch`), so a token on a tombstoned
 * account records none.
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

	// fail closed: `null` must never read as full authority (`parse_token_scope`)
	const scope = parse_stored_token_scope(row.scope);
	if (scope === null) {
		deps.log.warn(`api_token.scope is unreadable for ${row.id}; refusing the credential`);
		return undefined;
	}

	return { ...row, scope };
};

/**
 * Record a use of an API token, setting its `last_used_at` to now. An `id` with no row
 * does nothing.
 *
 * @param id - the public token id
 * @param ip - the client's address, `undefined` to clear the `last_used_ip` of an earlier
 *   use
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
 * The id of the account that owns a live API token, or `undefined` when the token is gone
 * or expired. It re-checks a token that has already authenticated, by its public id, and
 * records no use.
 *
 * It checks neither that the account is live nor that the stored scope is readable. The
 * credential keeps the scope it was admitted with.
 *
 * @param id - the public token id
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
 * Revoke (delete) every API token of an account, and return how many there were, expired
 * ones included. The connections they opened stay open (module doc).
 *
 * Locks the rows in id order before it deletes them, so that two deletes of the same rows
 * wait and don't deadlock (`docs/security.md` §Row Locks).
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
 * Revoke (delete) one API token of an account. `false` when the account has no such
 * token, whether or not another account does. The connections it opened stay open (module
 * doc).
 *
 * @param id - the public token id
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
 * Every API token of an account, newest first, without its `token_hash`. Expired tokens
 * are included.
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
 * Enforce a per-account token cap by deleting the oldest tokens, never `keep_id`, the one
 * just minted. It keeps `keep_id` and the newest `max_tokens - 1` others, so a cap below
 * 1 keeps `keep_id` alone. Expired tokens count toward the cap.
 *
 * Run it in the transaction that inserted the token, which first locks the account row
 * (`query_account_lock_live`). Without the lock, two concurrent mints don't see each
 * other's row, and both commit above the cap.
 *
 * Close the returned tokens' connections once the transaction commits (module doc).
 *
 * @param keep_id - excluded by id because it may not be the newest by `created_at`, which
 *   is the transaction's start: a mint that waited for the account lock can carry the
 *   older time
 * @returns the evicted tokens' public ids
 */
export const query_api_token_enforce_limit = async (
	deps: QueryDeps,
	account_id: string,
	keep_id: string,
	max_tokens: number
): Promise<Array<string>> => {
	const rows = await deps.db.query<{ id: string }>(
		// `id` breaks `created_at` ties, so the `OFFSET` keeps the same rows on each
		// evaluation; the victims are then locked in id order
		// (`query_revoke_all_api_tokens_for_account`)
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
