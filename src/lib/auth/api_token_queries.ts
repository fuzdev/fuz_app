/**
 * API token queries, over rows that hold the token's blake3 hash and never the raw token.
 *
 * Deleting a token doesn't end the connections it opened. The caller closes them once the
 * transaction commits (`queue_connection_close`), except for the tokens
 * `create_capped_api_token` evicts, whose closes it queues.
 *
 * Nothing sweeps expired tokens. One stays listed, and counts toward the cap, until it is
 * revoked or evicted, or its account is purged.
 *
 * Twin of the Rust `fuz_auth/src/api_token_queries.rs`.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { queue_connection_close } from '../actions/connection_closer.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { assert_row } from '../db/assert_row.ts';
import { columns_sql, iso8601_timestamp_expr, omit_columns } from '../db/sql_columns.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { query_account_lock_live } from './account_queries.ts';
import { DEFAULT_MAX_TOKENS } from './account_route_schema.ts';
import type { ApiToken } from './account_schema.ts';
import { generate_api_token, hash_api_token } from './api_token.ts';
import type { AuditEmitterContext } from './audit_emitter.ts';
import { EXPIRES_IN_MS_SQL } from './credential_deadline.ts';
import type { BuiltinCredentialType } from './credential_type_schema.ts';
import type { RevokingActionFactoryDeps } from './deps.ts';
import { query_session_is_live } from './session_queries.ts';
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
 * `create_capped_api_token` is the mint to call for a signed-in user: it does what
 * follows, and writes the audit row.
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
export const query_api_token_find_for_account = async (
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

/**
 * What `create_capped_api_token` needs of a request. `ActionContext` satisfies it when its
 * action has `side_effects: true`.
 */
export interface CreateCappedApiTokenContext extends AuditEmitterContext {
	/** The audit row's `ip`. */
	client_ip: string;
	/** The credential the request authenticated with, for the audit row's metadata. */
	credential_type: BuiltinCredentialType | null;
	/** The session that authorizes the mint, by its token hash. `null` mints nothing. */
	session_hash: string | null;
}

export interface CreateCappedApiTokenOptions {
	deps: RevokingActionFactoryDeps;
	/** The request, its `db` the transaction to mint in. */
	ctx: CreateCappedApiTokenContext;
	/** The account to mint for, which must be the session's own. */
	account_id: Uuid;
	name: string;
	scope: TokenScope;
	/** `null` for a token that never expires. */
	expires_at: Date | null;
	/**
	 * The most tokens the account keeps, the new one included. `null` evicts nothing.
	 *
	 * @default DEFAULT_MAX_TOKENS
	 */
	max_tokens?: number | null;
}

/** What `create_capped_api_token` minted. Twin of the Rust `CappedApiToken`. */
export interface CappedApiToken {
	/** The raw token, a live credential. It can't be read back, so show it to the user now. */
	token: string;
	/** The public token id. */
	id: string;
	/** The stored expiry as a wire timestamp, `null` for a token that never expires. */
	expires_at: string | null;
}

/**
 * Mint an API token under the session that authorizes it: insert its hashed row, enforce
 * the account's cap unless `max_tokens` is `null`, and write the `token_create` audit row.
 * The connections of the tokens the cap evicts close once the transaction commits.
 *
 * It first locks the account row and reads the session again, since both were read before
 * the transaction. If a delete, a password change, or a revoke has ended either since,
 * nothing is minted. A delete or a password change still to commit waits on the lock, then
 * revokes the token.
 *
 * It writes no audit row for an eviction: `token_create` records the mint that caused it.
 *
 * Twin of the Rust `fuz_auth::create_capped_api_token`.
 *
 * @returns `null` when the account or the session is no longer live, which a caller
 *   answers as it does a dead credential
 * @mutates `options.ctx.post_commit_effects` - appends the closes and the audit row's
 *   listener fan-out
 * @throws Error when the scope's document is too large to store (`serialize_token_scope`)
 * @throws Error when `ctx.db` is no transaction, by then with the token stored
 *   (`AuditEmitter.emit`)
 */
export const create_capped_api_token = async (
	options: CreateCappedApiTokenOptions
): Promise<CappedApiToken | null> => {
	const {
		deps,
		ctx,
		account_id,
		name,
		scope,
		expires_at,
		max_tokens = DEFAULT_MAX_TOKENS
	} = options;
	if (
		!(await query_account_lock_live(ctx, account_id)) ||
		ctx.session_hash === null ||
		!(await query_session_is_live(ctx, ctx.session_hash, account_id))
	) {
		return null;
	}

	const { token, id, token_hash } = generate_api_token();
	const row = await query_create_api_token(
		ctx,
		id,
		account_id,
		name,
		token_hash,
		scope,
		expires_at
	);

	if (max_tokens !== null) {
		const evicted = await query_api_token_enforce_limit(ctx, account_id, id, max_tokens);
		for (const api_token_id of evicted) {
			queue_connection_close(ctx, deps.connection_closer, { kind: 'token', api_token_id });
		}
	}

	await deps.audit.emit(ctx, {
		event_type: 'token_create',
		account_id,
		ip: ctx.client_ip,
		metadata: { token_id: id, name, credential_type: ctx.credential_type ?? undefined }
	});

	return { token, id, expires_at: row.expires_at };
};
