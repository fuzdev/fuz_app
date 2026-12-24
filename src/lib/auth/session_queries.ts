/**
 * Auth session queries, over rows keyed by the blake3 hash of the session token. The
 * cookie carries the raw token, and the database stores only the hash, so a parameter or
 * result named `token_hash`, or a session's `id`, is that hash (`hash_session_token`).
 *
 * Deleting a session doesn't end the connections it opened. The caller closes them once
 * the transaction commits (`queue_connection_close`).
 *
 * @module
 */

import { hash_blake3 } from '@fuzdev/fuz_util/hash_blake3.ts';

import { generate_random_base64url } from '../crypto.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { columns_sql, iso8601_timestamp_expr, qualify_columns } from '../db/sql_columns.ts';
import {
	find_page_after_sql,
	find_page_micros_sql,
	find_page_order_sql,
	to_find_page,
	type FindPage,
	type FindPagePosition,
	type FindPageRow
} from '../db/find_page.ts';
import {
	ADMIN_SESSION_FIND_CURSOR_GRAMMAR,
	type AuthSession,
	type SessionId
} from './account_schema.ts';
import { DEFAULT_MAX_SESSIONS } from './account_route_schema.ts';
import { EXPIRES_IN_MS_SQL } from './credential_deadline.ts';

/** The session lifetime in whole seconds, which the insert's interval spells. */
const AUTH_SESSION_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

/**
 * Session lifetime in milliseconds, 30 days. Keep `SESSION_AGE_MAX`, the cookie's, equal
 * to it.
 *
 * An **absolute** cap: `expires_at` is set once, at mint, and never extended, since a
 * sliding window would renew a leaked cookie forever (`docs/security.md` §Session
 * Security).
 */
export const AUTH_SESSION_LIFETIME_MS = AUTH_SESSION_LIFETIME_SECONDS * 1000;

/** Hash a raw session token to its storage key, the hex blake3 hash. The one place a token becomes a `SessionId`. */
export const hash_session_token = (token: string): SessionId => {
	return hash_blake3(token) as SessionId;
};

/** A cryptographically random session token: 32 bytes, base64url-encoded. */
export const generate_session_token = (): string => {
	return generate_random_base64url();
};

/**
 * `AUTH_SESSION_LIFETIME_MS` as the SQL interval the session insert adds to
 * `NOW()` — `INTERVAL '2592000 seconds'`, the Rust spine's literal. Elapsed
 * seconds, not `'30 days'`: a day interval is calendar time in the session's
 * time zone, so a session crossing a DST change would live an hour more or
 * less.
 */
const AUTH_SESSION_LIFETIME_SQL = `INTERVAL '${AUTH_SESSION_LIFETIME_SECONDS} seconds'`;

/**
 * Insert a session, expiring `AUTH_SESSION_LIFETIME_MS` after the database's `NOW()`, the
 * clock `query_session_get_valid` checks it on. `create_capped_session` is the mint to
 * call: it generates the token and applies the cap. Twin of the Rust
 * `query_create_session`.
 */
export const query_create_session = async (
	deps: QueryDeps,
	token_hash: string,
	account_id: string
): Promise<void> => {
	await deps.db.query(
		`INSERT INTO auth_session (id, account_id, expires_at)
		 VALUES ($1, $2, NOW() + ${AUTH_SESSION_LIFETIME_SQL})`,
		[token_hash, account_id]
	);
};

/**
 * The full `auth_session` column set, which reads name instead of `SELECT *`
 * (`ACCOUNT_COLUMNS` has why). Keep it in sync with `AuthSession` and the migration
 * chain's end state: `auth/migrations/full_auth_schema.sql` still creates `last_seen_at`,
 * which a later migration drops.
 */
export const AUTH_SESSION_COLUMNS = [
	'id',
	'account_id',
	'created_at',
	'expires_at'
] as const satisfies ReadonlyArray<keyof AuthSession>;

/** The `auth_session` timestamp override, by row qualifier (`''` bare, `s` for the admin listing's JOIN). */
const auth_session_expr = iso8601_timestamp_expr(AUTH_SESSION_COLUMNS, [
	'created_at',
	'expires_at'
]);

/** A live `auth_session` row and how long it has left. */
export interface ValidAuthSession extends AuthSession {
	/**
	 * Milliseconds until the session expires, on the database clock, read in the statement
	 * that found it unexpired. So it agrees with that check whatever this server's clock
	 * says.
	 */
	expires_in_ms: number;
}

/** A session that exists and has not expired. A revoked session has no row, so it reads `undefined` like an unknown one. */
export const query_session_get_valid = async (
	deps: QueryDeps,
	token_hash: string
): Promise<ValidAuthSession | undefined> => {
	return deps.db.query_one<ValidAuthSession>(
		`SELECT ${columns_sql(AUTH_SESSION_COLUMNS, auth_session_expr(''))}, ${EXPIRES_IN_MS_SQL} AS expires_in_ms FROM auth_session WHERE id = $1 AND expires_at > NOW()`,
		[token_hash]
	);
};

/**
 * Whether a session still lives: it exists, belongs to the account, and has not expired.
 *
 * It is the re-read for a write a session authorized, such as a token mint. The session
 * was resolved before the transaction, so a password change can have revoked it since. Run
 * it in the write's transaction, after `query_account_lock_live`: a change that committed
 * before the lock was granted is seen here, and a later one waits for this transaction and
 * then revokes what it wrote.
 *
 * The session row is not locked, and a logout takes no account lock, so a logout can still
 * commit right after this read. Twin of the Rust `fuz_auth::query_session_is_live`.
 *
 * @param id - the session's id, its token hash
 */
export const query_session_is_live = async (
	deps: QueryDeps,
	id: string,
	account_id: string
): Promise<boolean> => {
	const row = await deps.db.query_one<{ id: string }>(
		`SELECT id FROM auth_session WHERE id = $1 AND account_id = $2 AND expires_at > NOW()`,
		[id, account_id]
	);
	return row !== undefined;
};

/**
 * The password hash of the account a live session belongs to, or `undefined` when the
 * session is no longer live or isn't `account_id`'s. A password change verifies
 * `current_password` against it.
 *
 * A password change, a delete, or a purge revokes the account's sessions in the
 * transaction that writes the account. So one statement that finds the session live reads
 * the hash it was resolved under, never a later change's.
 *
 * It locks nothing. The write that follows takes the account row and reads the session
 * again (`query_session_is_live`). Twin of the Rust
 * `fuz_auth::query_session_live_password_hash`.
 *
 * @param id - the session's id, its token hash
 */
export const query_session_live_password_hash = async (
	deps: QueryDeps,
	id: string,
	account_id: string
): Promise<string | undefined> => {
	const row = await deps.db.query_one<{ password_hash: string }>(
		`SELECT a.password_hash FROM auth_session s JOIN account a ON a.id = s.account_id
		 WHERE s.id = $1 AND s.account_id = $2 AND s.expires_at > NOW()`,
		[id, account_id]
	);
	return row?.password_hash;
};

/**
 * Revoke (delete) a session by its token hash, whichever account it belongs to. The
 * connections it opened stay open (module doc).
 *
 * `_unscoped`: nothing checks the owner, so take the hash from the request's own
 * authenticated session, as a logout does. For a session id a user supplies, call
 * `query_session_revoke_for_account`.
 */
export const query_session_revoke_by_hash_unscoped = async (
	deps: QueryDeps,
	token_hash: string
): Promise<void> => {
	await deps.db.query(`DELETE FROM auth_session WHERE id = $1`, [token_hash]);
};

/**
 * Revoke (delete) a session if it belongs to the account. The connections it opened stay
 * open (module doc).
 *
 * @returns `true` if a session was revoked, `false` if none has that hash or it is another account's
 */
export const query_session_revoke_for_account = async (
	deps: QueryDeps,
	token_hash: string,
	account_id: string
): Promise<boolean> => {
	const rows = await deps.db.query<{ id: string }>(
		`DELETE FROM auth_session WHERE id = $1 AND account_id = $2 RETURNING id`,
		[token_hash, account_id]
	);
	return rows.length > 0;
};

/**
 * Revoke (delete) every session of an account, and return how many there were. The
 * connections they opened stay open (module doc).
 *
 * Locks its rows in id order before it deletes them (`ORDER BY id FOR UPDATE`), as every
 * multi-row delete of `auth_session` rows here does. So two that reach the same rows wait
 * one on the other, where the orders their plans walk could deadlock. Twin of the Rust
 * `fuz_auth::query_session_revoke_all_for_account`.
 */
export const query_session_revoke_all_for_account = async (
	deps: QueryDeps,
	account_id: string
): Promise<number> => {
	const rows = await deps.db.query<{ id: string }>(
		`DELETE FROM auth_session
		 WHERE id IN (SELECT id FROM auth_session WHERE account_id = $1 ORDER BY id FOR UPDATE)
		 RETURNING id`,
		[account_id]
	);
	return rows.length;
};

/**
 * The newest `limit` sessions of an account, newest first. Expired sessions are included
 * until the auth cleanup deletes them, unlike in `query_session_find_all_active`.
 */
export const query_session_find_for_account = async (
	deps: QueryDeps,
	account_id: string,
	limit = 50
): Promise<Array<AuthSession>> => {
	return deps.db.query<AuthSession>(
		`SELECT ${columns_sql(AUTH_SESSION_COLUMNS, auth_session_expr(''))} FROM auth_session WHERE account_id = $1 ORDER BY auth_session.created_at DESC, auth_session.id DESC LIMIT $2`,
		[account_id, limit]
	);
};

/**
 * Enforce a per-account session cap by deleting the oldest sessions, never `keep_id`, the
 * one just minted. It keeps `keep_id` and the newest `max_sessions - 1` others, so a cap
 * below 1 keeps `keep_id` alone. Expired sessions not yet swept count toward the cap.
 *
 * Run it in the transaction that inserted the session. For an account that already existed,
 * that transaction first locks the account row (`query_account_lock_verified`): without
 * the lock, two concurrent mints don't see each other's row, and both commit above the cap.
 *
 * Close the returned sessions' connections once the transaction commits (module doc).
 *
 * Twin of the Rust `query_session_enforce_limit`.
 *
 * @param keep_id - excluded by id because it may not be the newest by `created_at`, which is the transaction's start: a mint that waited for the account lock can carry the older time
 * @returns the evicted sessions' ids
 */
export const query_session_enforce_limit = async (
	deps: QueryDeps,
	account_id: string,
	keep_id: string,
	max_sessions: number
): Promise<Array<string>> => {
	const rows = await deps.db.query<{ id: string }>(
		// `id` breaks `created_at` ties, so the `OFFSET` keeps the same rows on each
		// evaluation; the victims are then locked in id order
		// (`query_session_revoke_all_for_account`)
		`DELETE FROM auth_session
		 WHERE id IN (
		   SELECT id FROM auth_session
		   WHERE id IN (
		     SELECT id FROM auth_session
		     WHERE account_id = $1 AND id <> $2
		     ORDER BY created_at DESC, id DESC
		     OFFSET $3
		   )
		   ORDER BY id
		   FOR UPDATE
		 ) RETURNING id`,
		// the others kept beside `keep_id`
		[account_id, keep_id, Math.max(max_sessions - 1, 0)]
	);
	return rows.map((row) => row.id);
};

/**
 * A page of the unexpired sessions of every account, newest first, each with its account's
 * username (`db/find_page.ts`). Twin of the Rust `query_session_find_all_active`.
 *
 * @param limit - the most sessions the page holds
 * @param after - the position to read after, `null` for the first page
 */
export const query_session_find_all_active = async (
	deps: QueryDeps,
	limit: number,
	after: FindPagePosition | null
): Promise<FindPage<AuthSession & { username: string }>> => {
	const rows = await deps.db.query<AuthSession & { username: string } & FindPageRow>(
		`SELECT ${qualify_columns(AUTH_SESSION_COLUMNS, 's', auth_session_expr('s'))}, a.username,
			${find_page_micros_sql('s')} AS page_micros
		 FROM auth_session s
		 JOIN account a ON a.id = s.account_id
		 WHERE s.expires_at > NOW()${after ? ` AND ${find_page_after_sql('s', 2, 3, 'hash')}` : ''}
		 ORDER BY ${find_page_order_sql('s')}
		 LIMIT $1`,
		after ? [limit + 1, after.micros, after.id] : [limit + 1]
	);
	return to_find_page(
		rows,
		limit,
		({ page_micros: _, ...session }) => session,
		ADMIN_SESSION_FIND_CURSOR_GRAMMAR.tags[0]!
	);
};

/**
 * Delete every expired session, and return their ids. Call `cleanup_expired_sessions`
 * (`auth/cleanup.ts`) instead, which also closes the connections those sessions opened:
 * the delete doesn't end them, and with the row gone `account_session_revoke` can't.
 *
 * Run it in a transaction and close after the commit, so the ids are in hand before the
 * delete is final: on a pool-level `Db`, a connection lost on the response leaves the rows
 * deleted and their ids unread. Concurrent calls return disjoint sets.
 *
 * Locks its rows in id order (`query_session_revoke_all_for_account`). Twin of the Rust
 * `query_session_cleanup_expired`.
 */
export const query_session_cleanup_expired = async (deps: QueryDeps): Promise<Array<string>> => {
	const rows = await deps.db.query<{ id: string }>(
		`DELETE FROM auth_session
		 WHERE id IN (SELECT id FROM auth_session WHERE expires_at <= NOW() ORDER BY id FOR UPDATE)
		 RETURNING id`
	);
	return rows.map((row) => row.id);
};

export interface CreateCappedSessionOptions {
	/** The transaction that locked or created the account (`create_capped_session`). */
	deps: QueryDeps;
	account_id: string;
	/**
	 * The most sessions the account keeps, the new one included. `null` evicts nothing.
	 *
	 * @default DEFAULT_MAX_SESSIONS
	 */
	max_sessions?: number | null;
}

/** What `create_capped_session` minted. Twin of the Rust `CappedSession`. */
export interface CappedSession {
	/** The raw session token, for `sign_session_cookie` — a live credential. */
	token: string;
	/** The token hashes of the sessions the cap evicted, empty without a cap. */
	evicted: Array<string>;
}

/**
 * Mint a session: generate a token, insert its hashed row, and enforce the account's cap,
 * unless `max_sessions` is `null`. Sign the token into a `Set-Cookie` line
 * (`sign_session_cookie`) and return it on the route's success, so the cookie is sent only
 * once the transaction has committed.
 *
 * For an account that already exists, first take its row lock in the same transaction
 * (`query_account_lock_verified`), and refuse on `false`. That orders the mint against a
 * password change or a delete, and makes the account's mints take turns, which the cap
 * rests on.
 *
 * Close the evicted sessions' connections once the transaction commits
 * (`queue_connection_close` with a `session` target): the eviction deletes only their rows.
 *
 * Twin of the Rust `fuz_auth::create_capped_session`.
 */
export const create_capped_session = async (
	options: CreateCappedSessionOptions
): Promise<CappedSession> => {
	const { deps, account_id, max_sessions = DEFAULT_MAX_SESSIONS } = options;
	const session_token = generate_session_token();
	const token_hash = hash_session_token(session_token);
	await query_create_session(deps, token_hash, account_id);

	const evicted =
		max_sessions !== null
			? await query_session_enforce_limit(deps, account_id, token_hash, max_sessions)
			: [];

	return { token: session_token, evicted };
};
