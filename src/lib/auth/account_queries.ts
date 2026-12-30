/**
 * Queries over the `account` and `actor` tables, and the locks on an account's row.
 *
 * A session or token mint, a password change, a grant revoke, an offer's create or accept,
 * and a removal of the account each lock its row before the other rows they write, so two
 * that conflict meet there first. A session or token revoke doesn't take it, nor does a scope
 * teardown, which ends grants and offers under its scope's lock. `docs/security.md`
 * §Row Locks has the order across tables.
 *
 * A lock lasts until its transaction ends, so one taken outside the write's transaction
 * orders nothing.
 *
 * Every query but `query_actor_by_id` has a Rust twin of its name, in
 * `fuz_auth/src/account_queries.rs` or `fuz_auth/src/actor_queries.rs`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';

import type { QueryDeps } from '../db/query_deps.ts';
import { assert_row } from '../db/assert_row.ts';
import {
	columns_sql,
	iso8601_timestamp_column,
	iso8601_timestamp_expr,
	omit_columns
} from '../db/sql_columns.ts';
import {
	to_admin_account,
	type Account,
	type AccountRow,
	type AccountWithPasswordHash,
	type Actor,
	type SessionAccount,
	type CreateAccountInput,
	type AdminAccountEntryJson
} from './account_schema.ts';
import { ADMIN_ACCOUNT_FIND_LIMIT_DEFAULT } from './admin_action_specs.ts';
import { ROLE_GRANT_COLUMNS } from './role_grant_queries.ts';
import { offer_pending_predicate, role_grant_active_sql } from './role_grant_sql.ts';

/**
 * The full `account` column set. Named columns make a read fail loud on schema drift,
 * where `SELECT *` silently omits a dropped column and the read sees `undefined`.
 *
 * Keep in sync with `Account` (the row less the hash), `AccountWithPasswordHash`, and the
 * migrations. Twin of the Rust `ACCOUNT_COLUMNS` (`fuz_auth/src/account_queries.rs`).
 */
export const ACCOUNT_COLUMNS = [
	'id',
	'username',
	'email',
	'email_verified',
	'password_hash',
	'created_at',
	'created_by',
	'updated_at',
	'updated_by',
	'deleted_at',
	'deleted_by'
] as const satisfies ReadonlyArray<keyof Account | keyof AccountWithPasswordHash>;

/** What every read returning an `Account` projects. Derived, so the hash stays off it by construction. */
const ACCOUNT_READ_COLUMNS = omit_columns(ACCOUNT_COLUMNS, 'password_hash');

/**
 * The `AccountRow` projection — the identity pair a request context holds.
 * Twin of the Rust `ACCOUNT_ROW_COLUMNS`.
 */
const ACCOUNT_ROW_COLUMNS = ['id', 'username'] as const satisfies ReadonlyArray<keyof AccountRow>;

/**
 * The `AccountWithPasswordHash` projection — the login lookup. Twin of the
 * Rust `ACCOUNT_WITH_PASSWORD_HASH_COLUMNS`.
 */
const ACCOUNT_WITH_PASSWORD_HASH_COLUMNS = [
	'id',
	'username',
	'password_hash'
] as const satisfies ReadonlyArray<keyof AccountWithPasswordHash>;

/**
 * The `SessionAccount` projection — `/status` and `account_verify`. Twin of
 * the Rust `ACCOUNT_SUMMARY_COLUMNS`.
 */
const ACCOUNT_SUMMARY_COLUMNS = [
	'id',
	'username',
	'email',
	'email_verified',
	'created_at'
] as const satisfies ReadonlyArray<keyof SessionAccount>;

/**
 * The full `actor` column set, named for the reason `ACCOUNT_COLUMNS` is. Keep in sync with
 * `Actor` and the migrations. Twin of the Rust `ACTOR_COLUMNS`
 * (`fuz_auth/src/actor_queries.rs`).
 */
export const ACTOR_COLUMNS = [
	'id',
	'account_id',
	'name',
	'created_at',
	'updated_at',
	'updated_by',
	'deleted_at',
	'deleted_by'
] as const satisfies ReadonlyArray<keyof Actor>;

/** The timestamp projection of a read on the bare `account` or `actor` table, which share these three columns. */
const account_actor_expr = iso8601_timestamp_expr(ACCOUNT_COLUMNS, [
	'created_at',
	'updated_at',
	'deleted_at'
])('');

/**
 * Error thrown by `query_create_account` when another account, tombstoned or not, holds the
 * username or the email. It doesn't say which. Twin of the Rust `AccountCreateError::Taken`.
 */
export class AccountTakenError extends Error {
	constructor() {
		super('the username or email is taken');
		this.name = 'AccountTakenError';
	}
}

/**
 * Create an account, without an actor (`query_create_account_with_actor` makes both).
 *
 * Pass a `username` parsed by `Username` and an `email` parsed by `Email`. Nothing here
 * refuses a username with an `@` or an email without one, and the login lookup rests on
 * both (`query_account_with_password_hash`). A username that isn't lowercase throws the
 * driver's check violation, not its unique one.
 *
 * A taken username or email leaves the caller's transaction usable, with nothing inserted.
 *
 * @throws AccountTakenError if another account holds the username, or the email in any case; a tombstoned account still holds its own
 */
export const query_create_account = async (
	deps: QueryDeps,
	input: CreateAccountInput
): Promise<Account> => {
	// The conflict is the statement's to handle: a unique violation's detail quotes the taken
	// value, which PostgreSQL writes to its log. It waits on an uncommitted holder either way.
	const row = await deps.db.query_one<Account>(
		`INSERT INTO account (username, password_hash, email)
		 VALUES ($1, $2, $3)
		 ON CONFLICT DO NOTHING
		 RETURNING ${columns_sql(ACCOUNT_READ_COLUMNS, account_actor_expr)}`,
		[input.username, input.password_hash, input.email ?? null]
	);
	if (!row) throw new AccountTakenError();
	return row;
};

/**
 * Find a live account by id, its `id` and `username` alone. `undefined` when there is none
 * or it is tombstoned: every credential resolves its account through this, and a tombstoned
 * account must not authenticate.
 */
export const query_account_by_id = async (
	deps: QueryDeps,
	id: string
): Promise<AccountRow | undefined> => {
	return deps.db.query_one<AccountRow>(
		`SELECT ${columns_sql(ACCOUNT_ROW_COLUMNS)} FROM account WHERE id = $1 AND deleted_at IS NULL`,
		[id]
	);
};

/** The client-safe summary of a live account, or `undefined` when it is gone or tombstoned. */
export const query_account_summary = async (
	deps: QueryDeps,
	id: string
): Promise<SessionAccount | undefined> => {
	return deps.db.query_one<SessionAccount>(
		`SELECT ${columns_sql(ACCOUNT_SUMMARY_COLUMNS, account_actor_expr)} FROM account WHERE id = $1 AND deleted_at IS NULL`,
		[id]
	);
};

/**
 * Find an account by username, case-insensitively, tombstoned or not: a tombstoned account
 * keeps its username reserved.
 */
export const query_account_by_username = async (
	deps: QueryDeps,
	username: string
): Promise<Account | undefined> => {
	return deps.db.query_one<Account>(
		`SELECT ${columns_sql(ACCOUNT_READ_COLUMNS, account_actor_expr)} FROM account WHERE LOWER(username) = LOWER($1)`,
		[username]
	);
};

/**
 * Find an account by email, case-insensitively, tombstoned or not: a tombstoned account
 * keeps its email reserved.
 */
export const query_account_by_email = async (
	deps: QueryDeps,
	email: string
): Promise<Account | undefined> => {
	return deps.db.query_one<Account>(
		`SELECT ${columns_sql(ACCOUNT_READ_COLUMNS, account_actor_expr)} FROM account WHERE LOWER(email) = LOWER($1)`,
		[email]
	);
};

/**
 * Find a live account by username or email, case-insensitively, with its password hash: the
 * login lookup. `undefined` when there is none or it is tombstoned.
 *
 * At most one account matches as long as every email holds an `@` and no username does,
 * which the caller of `query_create_account` sees to.
 */
export const query_account_with_password_hash = async (
	deps: QueryDeps,
	username_or_email: string
): Promise<AccountWithPasswordHash | undefined> => {
	return deps.db.query_one<AccountWithPasswordHash>(
		`SELECT ${columns_sql(ACCOUNT_WITH_PASSWORD_HASH_COLUMNS)} FROM account
		 WHERE (LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1))
		   AND deleted_at IS NULL`,
		[username_or_email]
	);
};

/**
 * Replace a live account's password hash, if the stored one is still `expected_hash`.
 *
 * The condition closes the race between verifying a password and writing the new hash: of
 * two changes verified against one hash, the second updates nothing.
 *
 * It revokes no session or token: the caller does, in the same transaction.
 * `updated_by` is left as it was: the account makes this change, not an actor.
 *
 * @param expected_hash - the hash the current password was verified against, not one read again since
 * @returns `false`, with nothing written, when the stored hash is another or the account is
 *   gone or tombstoned. Treat it as a failed verify
 * @mutates `account` row - sets `password_hash` and `updated_at`
 */
export const query_update_account_password = async (
	deps: QueryDeps,
	id: string,
	password_hash: string,
	expected_hash: string
): Promise<boolean> => {
	const rows = await deps.db.query<{ id: string }>(
		`UPDATE account SET password_hash = $1, updated_at = NOW()
		 WHERE id = $2 AND password_hash = $3 AND deleted_at IS NULL
		 RETURNING id`,
		[password_hash, id, expected_hash]
	);
	return rows.length > 0;
};

/**
 * Lock a live account's row for a session mint, if it still holds the password hash the
 * login verified.
 *
 * A login verifies outside any transaction, so a password change or a delete can commit
 * before the session is inserted, and its revoke-all then misses the session. Run this
 * first in the mint's transaction, and mint nothing on `false`. A change that committed
 * first is seen here, and a later one waits for the mint and then revokes the session.
 *
 * `FOR NO KEY UPDATE`, which conflicts with itself, so the mints of one account take turns.
 * The session cap needs that: two mints running together don't count each other's
 * uncommitted session, and both commit above the cap. An insert that only references the
 * account doesn't wait on it.
 *
 * @param deps - query dependencies (must be the mint's transaction)
 * @param password_hash - the hash the password was verified against
 * @returns `false` when the account is gone or tombstoned, or its hash changed
 */
export const query_account_lock_verified = async (
	deps: QueryDeps,
	id: string,
	password_hash: string
): Promise<boolean> => {
	const row = await deps.db.query_one<{ id: string }>(
		`SELECT id FROM account
		 WHERE id = $1 AND deleted_at IS NULL AND password_hash = $2
		 FOR NO KEY UPDATE`,
		[id, password_hash]
	);
	return row !== undefined;
};

/**
 * Lock a live account's row, for a write authorized by a credential read before the write's
 * transaction, or for the account's soft delete.
 *
 * A delete can commit between that read and the write. Run this first in the transaction,
 * and refuse on `false`. A delete that committed first is seen here, and a later one waits
 * for the write. It doesn't show that the credential itself is still live: a write that
 * needs that reads it next, under the lock (`query_session_is_live`). A soft delete takes
 * it after its last-admin guard, never before (`docs/security.md` §Last-admin guard).
 *
 * `FOR NO KEY UPDATE`, as `query_account_lock_verified` is and for the same reason: the
 * token cap needs one account's mints to take turns. A write that needs only to be ordered
 * against a delete takes `query_account_lock_live_parties` or
 * `query_account_lock_live_many`, whose holders don't wait on each other.
 *
 * @param deps - query dependencies (must be the write's transaction)
 * @returns `false` when the account is gone or tombstoned
 */
export const query_account_lock_live = async (deps: QueryDeps, id: string): Promise<boolean> => {
	const row = await deps.db.query_one<{ id: string }>(
		`SELECT id FROM account WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE`,
		[id]
	);
	return row !== undefined;
};

/**
 * The key of the advisory lock every purge takes (`query_account_purge_advisory_lock`): the
 * ASCII of `fuz_` and `purg`.
 *
 * Two-`int4` keys are a key space apart from the single `bigint` key the migration runner
 * takes. The first half is reserved to this lock, and the scope locks have their own
 * (`SCOPE_ADVISORY_LOCK_CLASS`). Twin of the Rust
 * `fuz_auth::account_queries::ACCOUNT_PURGE_ADVISORY_LOCK_KEY`.
 */
export const ACCOUNT_PURGE_ADVISORY_LOCK_KEY: readonly [number, number] = [
	0x6675_7a5f, 0x7075_7267
];

/**
 * Take the advisory lock that makes purges take turns, until the transaction ends. Run it
 * first in a purge's transaction, holding no row.
 *
 * Two purges' cascades can reach the same rows, such as the offers between the two
 * accounts, each in its own order, and no row lock taken before the cascade covers them all.
 * It orders purges against each other only. A writer that takes the account's row meets a
 * purge there (`query_account_lock_for_purge`).
 *
 * @param deps - query dependencies (must be the purge's transaction)
 */
export const query_account_purge_advisory_lock = async (deps: QueryDeps): Promise<void> => {
	await deps.db.query('SELECT pg_advisory_xact_lock($1, $2)', [...ACCOUNT_PURGE_ADVISORY_LOCK_KEY]);
};

/**
 * Lock the account row of the actor a grant is revoked from, tombstoned or not,
 * `FOR NO KEY UPDATE`. Locks nothing when there is no such actor.
 *
 * `query_revoke_role_grant` takes it before the offers and the grant. A caller that reads
 * or locks something of the revokee's ahead of that query takes it first itself, after the
 * last-admin guard's first count when the grant is a global `admin`
 * (`docs/security.md` §Last-admin guard).
 *
 * While it is held, no offer to or from the account is made, and the account accepts none.
 * An accept of an offer the revokee made waits too, so it reads the revokee's authority
 * either before the revoke or after it (`query_account_lock_for_offer_accept`).
 *
 * @param deps - query dependencies (must be the revoke's transaction)
 */
export const query_account_lock_for_revoke = async (
	deps: QueryDeps,
	actor_id: string
): Promise<void> => {
	await deps.db.query(
		`SELECT a.id FROM actor act JOIN account a ON a.id = act.account_id
		 WHERE act.id = $1
		 FOR NO KEY UPDATE OF a`,
		[actor_id]
	);
};

/**
 * Lock an account's row for its purge, tombstoned or not, `FOR UPDATE`.
 *
 * Run it before the purge writes or deletes anything of the account's. A purge that
 * reached the row only at its `DELETE` would already hold the account's sessions and
 * tokens, and could deadlock with a writer that holds the row and goes on to them, such as
 * a login evicting at the cap.
 *
 * It comes after `query_account_purge_advisory_lock` and the removal guards, which then run
 * again under it (`docs/security.md` §Last-admin guard).
 *
 * @param deps - query dependencies (must be the purge's transaction)
 * @returns `false` when there is no such account
 */
export const query_account_lock_for_purge = async (
	deps: QueryDeps,
	id: string
): Promise<boolean> => {
	const row = await deps.db.query_one<{ id: string }>(
		`SELECT id FROM account WHERE id = $1 FOR UPDATE`,
		[id]
	);
	return row !== undefined;
};

/**
 * Lock the rows of whichever of these accounts are live, for a write that must be ordered
 * against a delete of any of them.
 *
 * To name the accounts by their actors, or to read their actors under the lock, take
 * `query_account_lock_live_parties`, which takes the same lock.
 *
 * `FOR SHARE` is the weakest lock that conflicts with a soft delete's `UPDATE`, so these
 * writes don't wait on each other. The rows are locked in one statement in id order, as the
 * last-admin guard (`query_count_active_accounts_with_global_role_locked`) takes them:
 * locked one statement at a time, two of the same accounts could be taken in opposite orders
 * and deadlock.
 *
 * @param deps - query dependencies (must be the write's transaction)
 * @returns the ids locked, those of the accounts neither gone nor tombstoned
 */
export const query_account_lock_live_many = async (
	deps: QueryDeps,
	ids: ReadonlyArray<string>
): Promise<Set<string>> => {
	if (ids.length === 0) return new Set();
	const rows = await deps.db.query<{ id: string }>(
		`SELECT id FROM account WHERE id = ANY($1) AND deleted_at IS NULL ORDER BY id FOR SHARE`,
		[ids]
	);
	return new Set(rows.map((row) => row.id));
};

/** An actor `query_account_lock_live_parties` read after its lock. */
export interface LockedPartyActor {
	id: Uuid;
	account_id: Uuid;
	/** The actor is not tombstoned (its account may still be). */
	live: boolean;
}

/**
 * What `query_account_lock_live_parties` locked and read: the live account
 * rows it holds `FOR SHARE`, and the parties' actors as read after the lock.
 * Twin of the Rust `fuz_auth::account_queries::LockedParties`.
 */
export class LockedParties {
	/** The ids of the account rows locked: neither deleted nor tombstoned. */
	readonly live_account_ids: ReadonlySet<Uuid>;
	/**
	 * The named actors, whatever their liveness, and every actor of a locked
	 * account, oldest first.
	 */
	readonly actors: ReadonlyArray<LockedPartyActor>;

	constructor(live_account_ids: ReadonlySet<Uuid>, actors: ReadonlyArray<LockedPartyActor>) {
		this.live_account_ids = live_account_ids;
		this.actors = actors;
	}

	/** The account's row is locked: neither deleted nor tombstoned. */
	account_is_live(account_id: Uuid): boolean {
		return this.live_account_ids.has(account_id);
	}

	/** The actor is live and its account's row is locked live. */
	actor_is_live(actor_id: Uuid): boolean {
		const actor = this.actors.find((a) => a.id === actor_id);
		return !!actor && actor.live && this.live_account_ids.has(actor.account_id);
	}

	/**
	 * The account a named actor belongs to, live or not — for a binding check
	 * (an offer's self-target) only, never as a liveness answer.
	 *
	 * @returns the account id, or `null` when no such actor exists
	 */
	actor_account_id(actor_id: Uuid): Uuid | null {
		return this.actors.find((a) => a.id === actor_id)?.account_id ?? null;
	}

	/** The live actors of a live account, oldest first; empty when the account isn't live. */
	account_live_actor_ids(account_id: Uuid): Array<Uuid> {
		if (!this.live_account_ids.has(account_id)) return [];
		return this.actors.filter((a) => a.account_id === account_id && a.live).map((a) => a.id);
	}
}

/**
 * Lock the live account rows of a write's parties, named by account or by actor, and read
 * their actors under the lock. The lock is `query_account_lock_live_many`'s, taken for the
 * same reasons.
 *
 * It refuses nothing: ask the result whether each party is live. Run it before the
 * transaction locks a row of any other table, since account rows come first
 * (`docs/security.md` §Row Locks).
 *
 * No actor row is locked. An actor is tombstoned or restored only under its account's row
 * lock (`query_actor_soft_delete`), which this holds for the live accounts.
 *
 * @param deps - query dependencies (must be the write's transaction)
 */
export const query_account_lock_live_parties = async (
	deps: QueryDeps,
	input: { account_ids?: ReadonlyArray<Uuid>; actor_ids?: ReadonlyArray<Uuid> }
): Promise<LockedParties> => {
	const account_ids = input.account_ids ?? [];
	const actor_ids = input.actor_ids ?? [];
	if (account_ids.length === 0 && actor_ids.length === 0) {
		return new LockedParties(new Set(), []);
	}
	// `IN (… UNION ALL …)`, not `OR a.id IN (…)`: the `OR` form defeats the
	// primary key and scans `account`. The rows are locked as the sort returns
	// them, in id order.
	const locked = await deps.db.query<{ id: Uuid }>(
		`SELECT a.id FROM account a
		 WHERE a.deleted_at IS NULL
		   AND a.id IN (SELECT u.id FROM unnest($1::uuid[]) AS u(id)
		                UNION ALL
		                SELECT act.account_id FROM actor act WHERE act.id = ANY($2::uuid[]))
		 ORDER BY a.id
		 FOR SHARE OF a`,
		[account_ids, actor_ids]
	);
	const live_account_ids = new Set(locked.map((row) => row.id));
	if (actor_ids.length === 0 && live_account_ids.size === 0) {
		return new LockedParties(live_account_ids, []);
	}
	// A second statement: one that waited on a row lock rechecks only the rows it
	// locked, so actors read in the locking statement would miss the tombstones of
	// a delete it waited on.
	const actors = await deps.db.query<LockedPartyActor>(
		`SELECT id, account_id, deleted_at IS NULL AS live FROM actor
		 WHERE id = ANY($1::uuid[]) OR account_id = ANY($2::uuid[])
		 ORDER BY created_at, id`,
		[actor_ids, [...live_account_ids]]
	);
	return new LockedParties(live_account_ids, actors);
};

/**
 * Lock the two account rows an offer accept is ordered by: the recipient's
 * `FOR NO KEY UPDATE`, and the grantor's `FOR SHARE`.
 *
 * The recipient's lock makes one account's accepts take turns, so the second claims after
 * the first has superseded the sibling offers. A removal of the recipient, a revoke of one
 * of its grants, and a new offer to it wait there too, as do its logins and token mints.
 *
 * The grantor's authority is re-read after this, unlocked. A revoke of the grantor's grant,
 * or a removal of the grantor, takes the grantor's row first, so it commits before that read
 * or waits for the accept. A scope teardown doesn't: the accept holds the scope lock
 * shared against it (`query_scope_lock_shared`).
 *
 * @param deps - query dependencies (must be the accept's transaction)
 * @param recipient_id - the accepting account
 * @param grantor_id - the grantor's account, locked whether or not it is tombstoned
 * @returns `false` when the recipient's account is gone or tombstoned
 */
export const query_account_lock_for_offer_accept = async (
	deps: QueryDeps,
	recipient_id: string,
	grantor_id: string
): Promise<boolean> => {
	const lock_grantor = async (): Promise<void> => {
		await deps.db.query(`SELECT id FROM account WHERE id = $1 FOR SHARE`, [grantor_id]);
	};
	// Two strengths can't share a locking clause, so two statements, the lower id
	// first: the order the last-admin guard and `query_account_lock_live_parties`
	// take, so neither waits on an accept in the opposite order.
	if (grantor_id < recipient_id) await lock_grantor();
	const recipient = await deps.db.query_one<{ id: string }>(
		`SELECT id FROM account WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE`,
		[recipient_id]
	);
	if (grantor_id > recipient_id) await lock_grantor();
	return recipient !== undefined;
};

/**
 * The identifying values an account's delete, undelete, or purge audit event keeps, so that
 * the id in an `audit_log` row can still be named once the account is gone. Mirrors the
 * Rust `AccountIdentitySnapshot`.
 */
export interface AccountIdentitySnapshot {
	username: string;
	email: string | null;
}

/**
 * Soft-delete an account, the tombstone `query_account_undelete` clears. Returns its
 * identity, or `undefined` when it is gone or already tombstoned.
 *
 * It writes the account's row alone: the caller tombstones the actors, revokes the sessions
 * and tokens, and ends the offers and invites. `updated_at` and `updated_by` stay as they
 * were, since a deletion isn't an edit.
 *
 * @param deleted_by - the actor deleting it
 */
export const query_account_soft_delete = async (
	deps: QueryDeps,
	id: string,
	deleted_by: string | null
): Promise<AccountIdentitySnapshot | undefined> => {
	return deps.db.query_one<AccountIdentitySnapshot>(
		`UPDATE account SET deleted_at = NOW(), deleted_by = $2
		 WHERE id = $1 AND deleted_at IS NULL
		 RETURNING username, email`,
		[id, deleted_by]
	);
};

/**
 * Hard-delete an account, tombstoned or not. **Irreversible**, and nothing here checks the
 * caller: restrict it to the keeper credential and confirm explicitly at the call site.
 * Returns the account's identity, or `undefined` when there is no such account.
 *
 * Run it after `query_account_lock_for_purge`, and after locking the account's offers
 * (`query_role_grant_offer_lock_for_account_removal`) and revoking its sessions and tokens.
 * The cascade takes those rows in no set order, which can deadlock with a write that takes
 * several of them in id order.
 *
 * The delete cascades to rows such as the account's actors, grants, offers, sessions, and
 * tokens. The cells and invites its actors created survive, still naming them. An
 * unclaimed invite still admits a signup, so delete those first
 * (`query_invite_delete_unclaimed_by_creators`). `audit_log` rows keep the purged ids.
 */
export const query_purge_account = async (
	deps: QueryDeps,
	id: string
): Promise<AccountIdentitySnapshot | undefined> => {
	return deps.db.query_one<AccountIdentitySnapshot>(
		`DELETE FROM account WHERE id = $1 RETURNING username, email`,
		[id]
	);
};

/**
 * Soft-delete one actor. Returns `false` when it is gone or already tombstoned.
 *
 * Hold its account's row in the same transaction, by a lock or a write:
 * `query_account_lock_live_parties` reads actors' tombstones resting on that.
 *
 * @param deleted_by - the actor deleting it
 */
export const query_actor_soft_delete = async (
	deps: QueryDeps,
	id: string,
	deleted_by: string | null
): Promise<boolean> => {
	const row = await deps.db.query_one<{ id: string }>(
		`UPDATE actor SET deleted_at = NOW(), deleted_by = $2
		 WHERE id = $1 AND deleted_at IS NULL
		 RETURNING id`,
		[id, deleted_by]
	);
	return row !== undefined;
};

/**
 * Clear an account's tombstone, the inverse of `query_account_soft_delete`. Returns the
 * account's identity, or `undefined` when it is gone or not tombstoned.
 *
 * It writes the account's row alone: the caller restores the actors
 * (`query_actor_undelete`), and what the delete revoked stays revoked. `updated_at` and
 * `updated_by` stay as they were.
 */
export const query_account_undelete = async (
	deps: QueryDeps,
	id: string
): Promise<AccountIdentitySnapshot | undefined> => {
	return deps.db.query_one<AccountIdentitySnapshot>(
		`UPDATE account SET deleted_at = NULL, deleted_by = NULL
		 WHERE id = $1 AND deleted_at IS NOT NULL
		 RETURNING username, email`,
		[id]
	);
};

/**
 * Clear one actor's tombstone. Returns `false` when it is gone or not tombstoned. Hold its
 * account's row, as for `query_actor_soft_delete`.
 */
export const query_actor_undelete = async (deps: QueryDeps, id: string): Promise<boolean> => {
	const row = await deps.db.query_one<{ id: string }>(
		`UPDATE actor SET deleted_at = NULL, deleted_by = NULL
		 WHERE id = $1 AND deleted_at IS NOT NULL
		 RETURNING id`,
		[id]
	);
	return row !== undefined;
};

export const query_create_actor = async (
	deps: QueryDeps,
	account_id: string,
	name: string
): Promise<Actor> => {
	const row = await deps.db.query_one<Actor>(
		`INSERT INTO actor (account_id, name) VALUES ($1, $2) RETURNING ${columns_sql(ACTOR_COLUMNS, account_actor_expr)}`,
		[account_id, name]
	);
	return assert_row(row, 'INSERT INTO actor');
};

/**
 * Every actor of an account, tombstoned ones included, oldest first. To resolve who a
 * request acts as, use `query_active_actors_by_account`.
 */
export const query_actors_by_account = async (
	deps: QueryDeps,
	account_id: string
): Promise<Array<Actor>> => {
	return deps.db.query<Actor>(
		`SELECT ${columns_sql(ACTOR_COLUMNS, account_actor_expr)} FROM actor WHERE account_id = $1 ORDER BY actor.created_at ASC, actor.id ASC`,
		[account_id]
	);
};

/**
 * The actors of an account that aren't tombstoned, oldest first. The account's own tombstone
 * isn't checked.
 */
export const query_active_actors_by_account = async (
	deps: QueryDeps,
	account_id: string
): Promise<Array<Actor>> => {
	return deps.db.query<Actor>(
		`SELECT ${columns_sql(ACTOR_COLUMNS, account_actor_expr)} FROM actor WHERE account_id = $1 AND deleted_at IS NULL ORDER BY actor.created_at ASC, actor.id ASC`,
		[account_id]
	);
};

/** Find an actor by id, tombstoned or not. */
export const query_actor_by_id = async (
	deps: QueryDeps,
	id: string
): Promise<Actor | undefined> => {
	return deps.db.query_one<Actor>(
		`SELECT ${columns_sql(ACTOR_COLUMNS, account_actor_expr)} FROM actor WHERE id = $1`,
		[id]
	);
};

/**
 * Whether an actor belongs to an account. A tombstoned actor still does: this answers
 * authorship, which outlives the actor's removal.
 */
export const query_actor_on_account = async (
	deps: QueryDeps,
	actor_id: string,
	account_id: string
): Promise<boolean> => {
	const row = await deps.db.query_one(`SELECT 1 FROM actor WHERE id = $1 AND account_id = $2`, [
		actor_id,
		account_id
	]);
	return row !== undefined;
};

/**
 * Create an account and its first actor, named for the username (`query_create_account` has
 * what it asks of the input, and what a taken username or email throws).
 *
 * Run it in a transaction: it is two inserts, and a failed second one otherwise leaves an
 * account with no actor.
 */
export const query_create_account_with_actor = async (
	deps: QueryDeps,
	input: CreateAccountInput
): Promise<{ account: Account; actor: Actor }> => {
	const account = await query_create_account(deps, input);
	const actor = await query_create_actor(deps, account.id, input.username);
	return { account, actor };
};

/** `ROLE_GRANT_COLUMNS` less the revocation columns and `source_offer_id`: the active-grant summary the admin listing projects (`RoleGrantWithActorId`). */
const ADMIN_ROLE_GRANT_COLUMNS = omit_columns(
	ROLE_GRANT_COLUMNS,
	'revoked_at',
	'revoked_by',
	'revoked_reason',
	'source_offer_id'
);

/**
 * The admin listing's active-grant summary timestamps — twin of the spine's
 * `role_grant_summary_columns`. The read is on the bare `role_grant` table.
 */
const admin_role_grant_expr = iso8601_timestamp_expr(ADMIN_ROLE_GRANT_COLUMNS, [
	'created_at',
	'expires_at'
])('');

/** Row shape for the active role_grants batch query — `ADMIN_ROLE_GRANT_COLUMNS`. */
interface RoleGrantWithActorId {
	id: Uuid;
	actor_id: Uuid;
	role: string;
	scope_kind: string | null;
	scope_id: Uuid | null;
	created_at: string;
	expires_at: string | null;
	granted_by: Uuid | null;
}

/** Row shape for the pending offers batch query. */
interface PendingOfferRow {
	id: Uuid;
	to_account_id: Uuid;
	from_actor_id: Uuid;
	from_username: string;
	role: string;
	scope_kind: string | null;
	scope_id: Uuid | null;
	created_at: string;
	expires_at: string;
}

export interface AdminAccountFindOptions {
	/**
	 * Max accounts to return, `null` for no limit. A wire caller's is bounded by
	 * `ADMIN_ACCOUNT_FIND_LIMIT_MAX` in the action's schema, not here.
	 *
	 * @default ADMIN_ACCOUNT_FIND_LIMIT_DEFAULT
	 */
	limit?: number | null;
	/**
	 * Accounts to skip.
	 *
	 * @default 0
	 */
	offset?: number | null;
	/**
	 * Whether to list tombstoned accounts beside the live ones.
	 *
	 * @default false
	 */
	include_deleted?: boolean | null;
}

/**
 * The accounts for the admin listing, oldest first, each with its oldest actor (tombstoned
 * or not, `null` for none), that actor's active role grants, and the pending, unexpired
 * offers made to the account. Its other actors and their grants aren't shown.
 *
 * An offer's `message` is left out on purpose: it would show every admin the grantors'
 * notes, which the audit log doesn't.
 *
 * The order is the Rust spine's: accounts by `created_at, username`, grants by
 * `created_at, role, scope_id, id`, offers by `expires_at, role, scope_id, id`. The text
 * keys compare under the database's collation, so two backends can order the same rows
 * differently.
 */
export const query_admin_account_find = async (
	deps: QueryDeps,
	options?: AdminAccountFindOptions
): Promise<Array<AdminAccountEntryJson>> => {
	const limit =
		options?.limit === null ? null : (options?.limit ?? ADMIN_ACCOUNT_FIND_LIMIT_DEFAULT);
	const offset = options?.offset ?? 0;
	const where = options?.include_deleted ? '' : 'WHERE deleted_at IS NULL';
	const account_query =
		limit == null
			? deps.db.query<Account>(
					`SELECT ${columns_sql(ACCOUNT_READ_COLUMNS, account_actor_expr)} FROM account ${where} ORDER BY account.created_at, account.username OFFSET $1`,
					[offset]
				)
			: deps.db.query<Account>(
					`SELECT ${columns_sql(ACCOUNT_READ_COLUMNS, account_actor_expr)} FROM account ${where} ORDER BY account.created_at, account.username LIMIT $1 OFFSET $2`,
					[limit, offset]
				);
	const accounts = await account_query;
	if (accounts.length === 0) return [];

	const account_ids = accounts.map((a) => a.id);

	const [actors, role_grants, pending_offers] = await Promise.all([
		deps.db.query<Actor>(
			`SELECT ${columns_sql(ACTOR_COLUMNS, account_actor_expr)} FROM actor WHERE account_id = ANY($1::uuid[]) ORDER BY actor.created_at, actor.name, actor.id`,
			[account_ids]
		),
		deps.db.query<RoleGrantWithActorId>(
			`SELECT ${columns_sql(ADMIN_ROLE_GRANT_COLUMNS, admin_role_grant_expr)}
			 FROM role_grant
			 WHERE actor_id IN (SELECT id FROM actor WHERE account_id = ANY($1::uuid[]))
			   AND ${role_grant_active_sql('')}
			 ORDER BY role_grant.created_at, role_grant.role, role_grant.scope_id, role_grant.id`,
			[account_ids]
		),
		deps.db.query<PendingOfferRow>(
			`SELECT po.id, po.to_account_id, po.from_actor_id, po.role, po.scope_kind, po.scope_id,
			        ${iso8601_timestamp_column('po', 'created_at')} AS created_at,
			        ${iso8601_timestamp_column('po', 'expires_at')} AS expires_at,
			        a.username AS from_username
			 FROM role_grant_offer po
			 JOIN actor act ON act.id = po.from_actor_id
			 JOIN account a ON a.id = act.account_id
			 WHERE po.to_account_id = ANY($1::uuid[])
			   AND ${offer_pending_predicate('po')}
			   AND po.expires_at > NOW()
			 ORDER BY po.expires_at ASC, po.role ASC, po.scope_id ASC, po.id ASC`,
			[account_ids]
		)
	]);

	// The first actor wins, the oldest in `created_at, name, id` order.
	// TODO show every actor of a multi-actor account, which changes `AdminAccountEntryJson`
	// and the admin UI
	const actor_by_account = new Map<Uuid, Actor>();
	for (const actor of actors) {
		if (!actor_by_account.has(actor.account_id)) actor_by_account.set(actor.account_id, actor);
	}

	// Group role_grants by actor_id
	const role_grants_by_actor = new Map<Uuid, Array<RoleGrantWithActorId>>();
	for (const role_grant of role_grants) {
		let list = role_grants_by_actor.get(role_grant.actor_id);
		if (!list) {
			list = [];
			role_grants_by_actor.set(role_grant.actor_id, list);
		}
		list.push(role_grant);
	}

	// Group pending offers by recipient account_id
	const offers_by_account = new Map<Uuid, Array<PendingOfferRow>>();
	for (const offer of pending_offers) {
		let list = offers_by_account.get(offer.to_account_id);
		if (!list) {
			list = [];
			offers_by_account.set(offer.to_account_id, list);
		}
		list.push(offer);
	}

	return accounts.map((account): AdminAccountEntryJson => {
		const actor = actor_by_account.get(account.id);
		const actor_role_grants = actor ? (role_grants_by_actor.get(actor.id) ?? []) : [];
		const account_offers = offers_by_account.get(account.id) ?? [];
		return {
			account: to_admin_account(account),
			actor: actor ? { id: actor.id, name: actor.name } : null,
			role_grants: actor_role_grants.map((p) => ({
				id: p.id,
				role: p.role,
				scope_kind: p.scope_kind,
				scope_id: p.scope_id,
				created_at: p.created_at,
				expires_at: p.expires_at,
				granted_by: p.granted_by
			})),
			pending_offers: account_offers.map((o) => ({
				id: o.id,
				role: o.role,
				scope_kind: o.scope_kind,
				scope_id: o.scope_id,
				from_actor_id: o.from_actor_id,
				from_username: o.from_username,
				created_at: o.created_at,
				expires_at: o.expires_at
			}))
		};
	});
};
