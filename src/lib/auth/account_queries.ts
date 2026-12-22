/**
 * Account and actor database queries.
 *
 * Provides CRUD operations for the account and actor tables.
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
import { ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT } from './admin_action_specs.ts';
import { ROLE_GRANT_COLUMNS } from './role_grant_queries.ts';
import { offer_pending_predicate, role_grant_active_sql } from './role_grant_sql.ts';

/**
 * The full `account` column set, named explicitly so a row read fails loud
 * on schema drift — `SELECT *` silently omits a dropped column, which a read
 * then misreads as `undefined`. Selecting named columns turns that drift into
 * a hard Postgres `column "..." does not exist`. Mirrors the Rust side
 * (`fuz_auth/src/account_queries.rs`), which selects named columns and
 * decodes them positionally. Keep in sync with `Account` (the row less the
 * hash), `AccountWithPasswordHash`, and the `account` DDL in
 * `auth/migrations/full_auth_schema.sql`.
 *
 * No read projects the whole set: `ACCOUNT_READ_COLUMNS` is the row less the
 * hash, and the narrower projections below name their columns.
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

/**
 * `ACCOUNT_COLUMNS` less `password_hash` — what every read returning an
 * `Account` projects, derived so the hash stays off it by construction.
 */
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
 * The full `actor` column set — the same fail-loud discipline as
 * `ACCOUNT_COLUMNS` (this module owns both tables). Keep in sync with
 * `Actor` and the `actor` DDL in `auth/migrations/full_auth_schema.sql`.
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

/**
 * The timestamp override both tables this module owns share (`ACTOR_COLUMNS`
 * carries the same triple); every read here is on the bare table. Actor
 * timestamps never reach the wire (the summaries carry `{id, name}` only —
 * see `actor_lookup_action_specs.ts` on timing-oracle avoidance), but `Actor`
 * declares them as strings, so the projection makes the row honest there too.
 */
const account_actor_expr = iso8601_timestamp_expr(ACCOUNT_COLUMNS, [
	'created_at',
	'updated_at',
	'deleted_at'
])('');

/**
 * Create a new account.
 *
 * @param deps - query dependencies
 * @param input - the account fields
 * @returns the created account
 * @mutates `account` table - inserts the new row
 */
export const query_create_account = async (
	deps: QueryDeps,
	input: CreateAccountInput
): Promise<Account> => {
	const row = await deps.db.query_one<Account>(
		`INSERT INTO account (username, password_hash, email)
		 VALUES ($1, $2, $3)
		 RETURNING ${columns_sql(ACCOUNT_READ_COLUMNS, account_actor_expr)}`,
		[input.username, input.password_hash, input.email ?? null]
	);
	return assert_row(row, 'INSERT INTO account');
};

/**
 * Find an **active** account by id (`deleted_at IS NULL`), as its identity
 * pair — the `AccountRow` a request context holds.
 *
 * This is the auth-resolution workhorse (every credential leg reads the
 * account through it) and the admin-target lookup, so it
 * deliberately excludes soft-deleted accounts: a tombstoned account must
 * not authenticate (`delete` = soft, `purge` = hard). Purge, which must operate on
 * soft-deleted rows too, uses `query_purge_account` directly. Projects
 * `id, username` only, so no handler holding a context account holds the
 * password hash. Twin of the Rust `query_account_by_id`.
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

/**
 * Load the client-safe summary of a live account (`deleted_at IS NULL`),
 * for `/status` and `account_verify` — the `SessionAccount` fields, never the
 * hash or the audit columns. A tombstoned account reads as gone, as a purged
 * one does: both callers answer an account removed since its credential was
 * read as the dead credential. Twin of the Rust `query_account_summary`.
 *
 * @param deps - query dependencies
 * @param id - the account id
 * @returns the summary, or `undefined` when the account is gone or tombstoned
 */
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
 * Find an account by username (case-insensitive).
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
 * Find an account by email (case-insensitive).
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
 * Find an **active** account by username **or** email (case-insensitive),
 * with its password hash — the login lookup, the one account read that
 * returns the hash, for a single login field accepting either identifier.
 *
 * One `OR` query: the two value spaces are disjoint on `@` (the `Username`
 * creation grammar forbids it, and an email always holds one), so at most one
 * row matches either identifier and no lookup order can change the answer.
 * The creation paths that bypass `Username` — `seed_dev_account` and the
 * testing fixtures — refuse `@` (`assert_username_not_email_shaped`).
 *
 * Excludes soft-deleted accounts (`deleted_at IS NULL`): a tombstoned account
 * must not authenticate. `query_account_by_username` / `query_account_by_email`
 * stay unfiltered because the invite-collision checks need to see soft-deleted
 * accounts (usernames and emails stay reserved after a soft-delete). Twin of
 * the Rust `query_account_with_password_hash`.
 *
 * @param deps - query dependencies
 * @param username_or_email - username or email address
 * @returns the matching active account's id, username and hash, or `undefined`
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
 * Update the password hash for an account, conditional on the current
 * stored hash matching `expected_hash` — the verify-write atomic guard.
 *
 * The condition closes the race where two concurrent password changes both
 * verify against the pre-update hash (loaded by the authorization phase
 * outside the route's transaction) and would otherwise both UPDATE,
 * silently clobbering whichever lands first. With the conditional WHERE,
 * the second UPDATE matches zero rows; the route reads the boolean
 * return and surfaces 401 instead of pretending success.
 *
 * Pass the same hash the verify ran against — the password change reads it
 * through its own session (`query_session_live_password_hash`).
 *
 * A tombstoned account matches nothing either: a delete can commit between
 * the authorization and the UPDATE, and a waiting UPDATE rereads the row the
 * delete committed, so the change never lands on a deleted account. Twin of
 * the Rust `query_update_account_password`.
 *
 * @returns `true` if the row was updated, `false` if `expected_hash` no
 *   longer matched (concurrent change won — caller should treat as a
 *   stale-credential failure) or the account is deleted.
 * `updated_by` is left as it was: a password change is account-grain, done by
 * the account rather than an actor, so it names no editor.
 *
 * @mutates `account` row - updates `password_hash` and `updated_at` only when
 *   the account is live and its stored hash equals `expected_hash`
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
 * Lock an account row for a credential mint, when the account is live and
 * still holds the password hash its authorization verified.
 *
 * A login verifies the password outside any transaction, so a password change
 * or an account delete can commit between the verify and the session insert —
 * and revoke "every session" before the new one exists. Run first in the
 * mint's transaction, this read waits on the row lock either writer holds and
 * then rereads the row as they committed it, so the mint is refused when the
 * hash changed or the tombstone landed; and once it holds the lock, either
 * writer waits for the mint to commit and then revokes what it minted. Both
 * writers write the account row before they revoke, which is what makes the
 * lock order them.
 *
 * `FOR NO KEY UPDATE`, the strength of their `UPDATE`s, so it also conflicts
 * with itself: the mints of one account take turns. The session cap needs
 * that. A mint inserts its session and evicts the oldest past the cap in one
 * transaction, and two mints running together each count without the other's
 * uncommitted row — both commit above the cap — while their evictions lock
 * the same old rows in orders the query plan picks, and can deadlock. Taken
 * in turn, the second mint runs its statements after the first commits and
 * counts its row. The foreign-key `FOR KEY SHARE` of a row inserted under the
 * account does not conflict with it, so no write that merely references the
 * account waits on a login. Besides the writers it orders against, it
 * conflicts with `query_account_lock_live` (the token mint, the same
 * strength), the `FOR SHARE` of `query_account_lock_live_many` (a write that
 * knows its account ids) and `query_account_lock_live_parties` (a write naming
 * parties by actor or account: an offer, invite, assign or cell grant
 * create), an offer accept's locks
 * (`query_account_lock_for_offer_accept`, the recipient's at this strength, a
 * grantor's shared), and the last-admin guard's `FOR NO KEY UPDATE`. None of
 * those waits on an account row while holding a session row, and once a mint
 * holds the lock it waits on nothing but the session rows its eviction
 * deletes, so no cycle runs through it. Twin of the Rust
 * `fuz_auth::account_queries::query_account_lock_verified`.
 *
 * @param deps - query dependencies (must be the mint's transaction)
 * @param id - the account the credential is for
 * @param password_hash - the hash the password was verified against
 * @returns `true` when the row is locked and current, `false` when it was deleted, tombstoned, or its hash changed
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
 * Lock a live account row for a credential mint authorized by a credential
 * the account already holds (`account_token_create`).
 *
 * The request's credential was resolved outside the mint's transaction, so an
 * account delete can commit between that read and the insert, revoking every
 * token before the new one exists. Run first in the mint's transaction, this
 * read waits on the delete's row lock and then sees its tombstone; once it
 * holds the lock, a delete waits for the mint to commit and then revokes the
 * token. The password is not re-checked: the mint verified none. Taken
 * `FOR NO KEY UPDATE` for the token cap, as the login's lock is for the session
 * cap — `query_account_lock_verified` has why, and what it conflicts with; a
 * token mint and a login of one account take turns too. A write that only
 * needs ordering against a delete takes `query_account_lock_live_parties`
 * (parties named by actor or account) or `query_account_lock_live_many`
 * (account ids known), which let such writes run together. A delete takes it too, after its last-admin
 * guard and before the guards' second pass (`account_delete` in
 * `admin_actions.ts`): the guard reads whether the target is an admin
 * unlocked. And `self_service_role_set` takes it first, so a toggle is refused
 * on a removed account, or a removal waits for it. Twin of the Rust
 * `fuz_auth::account_queries::query_account_lock_live`.
 *
 * @param deps - query dependencies (must be the mint's, the delete's, or the toggle's transaction)
 * @param id - the account the credential is for, or the account the delete removes
 * @returns `true` when the row is locked and not tombstoned, `false` when it was deleted or tombstoned
 */
export const query_account_lock_live = async (deps: QueryDeps, id: string): Promise<boolean> => {
	const row = await deps.db.query_one<{ id: string }>(
		`SELECT id FROM account WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE`,
		[id]
	);
	return row !== undefined;
};

/**
 * The key of the advisory lock every purge takes
 * (`query_account_purge_advisory_lock`): the ASCII of `fuz_` and `purg`.
 *
 * The two-`int4` form, `pg_advisory_xact_lock(int4, int4)`, a key space apart
 * from the single `bigint` key the migration runner's per-namespace
 * `pg_advisory_xact_lock(bigint)` takes, so no namespace's hash can collide with it.
 * Its first half is reserved to this lock; the scope locks take `fuzs`
 * (`SCOPE_ADVISORY_LOCK_CLASS` in `auth/role_grant_queries.ts`).
 * Twin of the Rust `fuz_auth::account_queries::ACCOUNT_PURGE_ADVISORY_LOCK_KEY`.
 */
export const ACCOUNT_PURGE_ADVISORY_LOCK_KEY: readonly [number, number] = [
	0x6675_7a5f, 0x7075_7267
];

/**
 * Take, for a purge, the transaction-scoped advisory lock every purge takes,
 * so two purges take turns.
 *
 * Two purges' cascades write rows both reach — the offers each account made to
 * the other, accepted and declined as well as pending, and the invites each
 * issued and the other claimed — in whatever order their plans walk them, and
 * no row lock a purge takes ahead of its cascade covers every such row. Held
 * from the purge's first statement, the lock makes a second purge wait before
 * it holds any row. Only purges take it, and a purge takes it holding nothing,
 * so it orders purges against each other and nothing else: every other writer
 * meets a purge at the rows it locks after this — the last-admin guard's (an
 * admin target's only), its account row (`query_account_lock_for_purge`), its
 * offers. Released when the transaction ends. Run first in the purge's
 * transaction. Twin of the Rust
 * `fuz_auth::account_queries::query_account_purge_advisory_lock`.
 *
 * @param deps - query dependencies (must be the purge's transaction)
 */
export const query_account_purge_advisory_lock = async (deps: QueryDeps): Promise<void> => {
	await deps.db.query('SELECT pg_advisory_xact_lock($1, $2)', [...ACCOUNT_PURGE_ADVISORY_LOCK_KEY]);
};

/**
 * Lock the account row of a revoke's revokee, by its actor, tombstoned or not,
 * `FOR NO KEY UPDATE`.
 *
 * Every revoke of a grant takes it, before it locks the offers it supersedes
 * and before it updates the grant. It keeps those offers from growing: an offer
 * to or from the account takes the row `FOR SHARE`
 * (`query_account_lock_live_parties`), so none is made while the revoke runs, and
 * an accept by the account takes it `FOR NO KEY UPDATE`
 * (`query_account_lock_for_offer_accept`), so none claims one. And it is the
 * lock an accept of an offer from the revokee is ordered by: the accept reads
 * its grantor's authority under the grantor's account row, and a revoke of that
 * authority takes the row here whether or not its last-admin guard ran (its
 * refusal applies only while the account holds an active global `admin`). A revoke
 * of a global `admin` grant takes it after the guard's first count, which
 * holds it already among the admins' rows in id order when the account is an
 * active admin, and reads whether it is one under it: a tombstoned revokee's
 * row is taken here, before the read, so an undelete (whose `UPDATE` holds the row)
 * commits before the read or waits for the revoke. Twin of the Rust
 * `fuz_auth::account_queries::query_account_lock_for_revoke`.
 *
 * @param deps - query dependencies (must be the revoke's transaction)
 * @param actor_id - the revokee actor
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
 * Lock an account row for its purge, tombstoned or not.
 *
 * Every writer of an account takes the account row before its other rows — a
 * credential mint its lock, a password change or a delete its `UPDATE` — and a
 * purge takes it first as well, ahead of the credential rows its revokes and
 * its cascade delete. A purge reaching the row only at its `DELETE` would hold
 * the account's sessions and tokens while waiting on a writer that holds the
 * row and goes on to those same rows: a login evicting at the cap, a password
 * change or a delete revoking. `FOR UPDATE`, the lock the purge's `DELETE`
 * takes anyway: it conflicts with every other lock on the row, so a writer
 * holding one is waited out, and a writer arriving later waits for the purge
 * and then finds no row. No `deleted_at` filter — a purge removes a tombstoned
 * account too. Run after `query_account_purge_advisory_lock` and, for an admin
 * target, the last-admin guard, which takes the row `FOR NO KEY UPDATE` among
 * every admin's in id order, so for an admin this only strengthens a lock the
 * purge already holds. The guards run again after it: they read whether the
 * target is an admin unlocked, and a non-admin target's row is the first the
 * purge holds of it, so an accept making it an admin commits before this lock
 * is granted. Twin of the Rust
 * `fuz_auth::account_queries::query_account_lock_for_purge`.
 *
 * @param deps - query dependencies (must be the purge's transaction)
 * @param id - the account to purge
 * @returns `true` when the row is locked, `false` when there is no such account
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
 * Lock live account rows in one statement, in id order, for a write that must
 * be ordered against a delete of any of them — a write that locks accounts it
 * already knows by id.
 *
 * A write that names its parties by actor, or needs their actors read under
 * the lock, takes `query_account_lock_live_parties` instead, which takes the
 * same lock: the spine's offer, invite, assign and cell grant creates do. A
 * caller may also take this one first, over an account a later query of
 * theirs locks again (`query_create_invite`).
 *
 * `FOR SHARE`: the weakest lock that conflicts with a delete's `UPDATE` of the
 * row, so these writes don't wait on one another. It also waits on a
 * credential mint's `FOR NO KEY UPDATE` (`query_account_lock_verified`), and a
 * mint waits on it — but a mint holding its lock waits on no row these writes
 * hold.
 *
 * The rows are locked as the sort returns them, so every caller takes them in
 * id order, as the last-admin guard
 * (`query_count_active_accounts_with_global_role_locked`) takes its
 * account rows: two transactions locking two of the same accounts never wait
 * on each other in opposite orders. Taken one statement per account, an offer
 * between two admins could hold one party's row while the guard held the
 * other's, each waiting on the other. Ids never change, so the sort key a
 * concurrent update could move is not one of them. As with
 * `query_account_lock_live`, a delete committed before the read is waited for
 * and its tombstone seen; one after it waits for the caller's commit. Twin of
 * the Rust `fuz_auth::account_queries::query_account_lock_live_many`.
 *
 * @param deps - query dependencies (must be the write's transaction)
 * @param ids - the accounts to lock
 * @returns the ids locked: those of the accounts neither deleted nor tombstoned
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
 * Lock the live account rows of a write's parties — accounts named by id and
 * the accounts of actors named by id — in one statement in id order, then
 * read the parties' actors under the lock.
 *
 * The lock is `query_account_lock_live_many`'s, which has why it is
 * `FOR SHARE` and taken in id order: an actor's account is resolved inside
 * the locking statement, and an actor's account never changes, so the
 * snapshot that resolution reads under decides nothing. Accounts named twice,
 * directly or through an actor, are locked once.
 *
 * The actors are read in a second statement after the lock: a statement that
 * waited on a row lock rechecks only the rows it locked, so actor rows read in
 * it would be the pre-wait snapshot's, while a fresh statement sees the actor
 * tombstones of a delete it waited on. A named actor is read whatever its
 * liveness (`LockedParties.actor_account_id`); every actor of every locked
 * account is read too (`LockedParties.account_live_actor_ids`). No actor row
 * is locked: actors are tombstoned and restored only under their account's
 * row lock, which this holds.
 *
 * Run it in the write's transaction, before it locks any actor, grant, offer
 * or cell grant row — the last-admin guard's order
 * (`query_count_active_accounts_with_global_role_locked`). Both lists empty
 * runs no statement. Twin of the Rust
 * `fuz_auth::account_queries::query_account_lock_live_parties`.
 *
 * @param deps - query dependencies (must be the write's transaction)
 * @param input - the accounts and the actors whose accounts to lock
 * @returns what was locked, and the parties' actors as read after the lock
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
	const actors = await deps.db.query<LockedPartyActor>(
		`SELECT id, account_id, deleted_at IS NULL AS live FROM actor
		 WHERE id = ANY($1::uuid[]) OR account_id = ANY($2::uuid[])
		 ORDER BY created_at, id`,
		[actor_ids, [...live_account_ids]]
	);
	return new LockedParties(live_account_ids, actors);
};

/**
 * Lock the account rows an offer accept is ordered by, in id order: the
 * recipient's `FOR NO KEY UPDATE`, and the grantor's `FOR SHARE` — the
 * grantor's authority the offer must still carry is re-checked under it.
 *
 * The recipient's lock is a credential mint's strength
 * (`query_account_lock_verified`), so it conflicts with itself: two accepts
 * by one recipient take turns, and the second claims after the first has
 * superseded its siblings. It conflicts with a delete's or a purge's first
 * write of the account (the soft-delete `UPDATE`,
 * `query_account_lock_for_purge`, the last-admin guard), so a removal of
 * the recipient waits here or is waited for whole, and never meets the accept
 * at its offers or its actor; with a revoke's `query_account_lock_for_revoke`,
 * so a revoke of the recipient's grant and the accept take turns; and with
 * `query_account_lock_live_parties`, so no offer to the recipient is made or
 * refreshed while the accept holds it. Cost: an accept waits behind the
 * recipient's own logins and token mints, which take the same lock.
 *
 * The grantor's share lock is what the grantor's authority is read under (an
 * unlocked read after this one, `query_actor_authority_context`): every write
 * that ends a grantor's grant takes the grantor's account row first — a revoke of the grant through
 * `query_account_lock_for_revoke` (whether or not its last-admin guard ran), a
 * delete through its write of the row, a purge through the last-admin guard
 * and `query_account_lock_for_purge` — so it either commits before the read,
 * which sees it, or waits for the accept to commit. The one exception is a
 * scope teardown, which ends the grants at its scope under the scope lock
 * exclusive: an accept of an offer at that scope holds that lock shared, and
 * the teardown supersedes every offer at its scope. A share lock on the
 * account, not on the grant: every removal takes the account first, so it
 * waits there holding nothing the accept needs.
 *
 * Two statements, as the two strengths can't share one locking clause, the
 * lower id first — the order the last-admin guard
 * (`query_count_active_accounts_with_global_role_locked`) and
 * `query_account_lock_live_parties` take account rows in — so an accept and a
 * guard over an admin recipient and its grantor never wait on each other in
 * opposite orders. Neither is filtered on the grantor's tombstone: the
 * authority read judges it. Twin of the Rust
 * `fuz_auth::account_queries::query_account_lock_for_offer_accept`.
 *
 * @param deps - query dependencies (must be the accept's transaction)
 * @param recipient_id - the accepting account
 * @param grantor_id - the grantor's account
 * @returns `true` when the recipient's row is locked and live, `false` when it was deleted or tombstoned
 */
export const query_account_lock_for_offer_accept = async (
	deps: QueryDeps,
	recipient_id: string,
	grantor_id: string
): Promise<boolean> => {
	const lock_grantor = async (): Promise<void> => {
		await deps.db.query(`SELECT id FROM account WHERE id = $1 FOR SHARE`, [grantor_id]);
	};
	if (grantor_id < recipient_id) await lock_grantor();
	const recipient = await deps.db.query_one<{ id: string }>(
		`SELECT id FROM account WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE`,
		[recipient_id]
	);
	if (grantor_id > recipient_id) await lock_grantor();
	return recipient !== undefined;
};

/**
 * Identifying values snapshotted into a deletion/purge audit event so the
 * identity behind a now-orphaned `audit_log` id isn't lost. Mirrors the
 * Rust `AccountIdentitySnapshot`.
 */
export interface AccountIdentitySnapshot {
	username: string;
	email: string | null;
}

/**
 * Soft-delete an account — the reversible tombstone (`delete` = soft).
 *
 * Stamps `deleted_at` + `deleted_by` (the initiator's actor) on the active
 * row — paired like `role_grant`'s `revoked_at` / `revoked_by`, and
 * deliberately leaving `updated_at` / `updated_by` untouched (deletion
 * isn't a content edit). Returns the identity snapshot for the
 * `account_delete` audit event, or `undefined` when no active row matched
 * (missing or already soft-deleted). Auth resolution
 * (`query_account_by_id`) already excludes soft-deleted accounts; the
 * caller revokes sessions/tokens.
 *
 * @mutates `account` row - sets `deleted_at` + `deleted_by` on one active row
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
 * Hard-purge an account — irreversible cascading removal (`purge` = hard).
 *
 * Physically deletes the row, cascading to actors, role_grants, sessions,
 * and tokens. Operates on active OR already-soft-deleted rows. Returns the
 * identity snapshot for the `account_purge` audit event, or `undefined`
 * when no row matched. The `audit_log` identity columns carry no FK, so
 * the purged id survives on historical rows for forensic correlation back
 * to the purge event.
 *
 * **Keeper-gated, loud, irreversible** — restrict to the keeper credential
 * and confirm explicitly at the call site. The `purge` name flags the danger.
 *
 * @mutates `account` table and downstream FK rows - DELETE cascades through actors/role_grants/sessions/tokens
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
 * Soft-delete one actor (sets `deleted_at` + `deleted_by`). Returns `true`
 * when an active row flipped, `false` when none matched. Emitted per actor
 * alongside the account-level soft-delete.
 *
 * @mutates `actor` row - sets `deleted_at` + `deleted_by` on one active row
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
 * Reactivate a soft-deleted account — clears the `deleted_at` /
 * `deleted_by` tombstone (the inverse of `query_account_soft_delete`).
 *
 * Operates only on a currently soft-deleted row (`deleted_at IS NOT NULL`)
 * and returns the identity snapshot for the `account_undelete` audit
 * event, or `undefined` when no soft-deleted row matched (missing or
 * already active). Reactivation does **not** restore the revoked
 * sessions/tokens — the account is live again but its principals re-auth
 * fresh. `updated_at` / `updated_by` stay untouched.
 *
 * @mutates `account` row - clears `deleted_at` + `deleted_by` on one soft-deleted row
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
 * Reactivate one soft-deleted actor (clears `deleted_at` / `deleted_by`).
 * Returns `true` when a soft-deleted row flipped back, `false` when none
 * matched. Emitted per actor alongside the account-level reactivation.
 *
 * @mutates `actor` row - clears `deleted_at` + `deleted_by` on one soft-deleted row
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

/**
 * Check if any account exists.
 */
export const query_account_has_any = async (deps: QueryDeps): Promise<boolean> => {
	const row = await deps.db.query_one<{ exists: boolean }>(
		`SELECT EXISTS(SELECT 1 FROM account) AS exists`
	);
	return row?.exists ?? false;
};

/**
 * Create a new actor for an account.
 *
 * @param deps - query dependencies
 * @param account_id - the owning account
 * @param name - display name (defaults to account username)
 * @returns the created actor
 * @mutates `actor` table - inserts the new row
 */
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
 * List every actor on an account, ordered by `created_at`, **including
 * soft-deleted (tombstoned) rows**.
 *
 * Used by the admin/snapshot handlers (`account_delete` / `account_purge` /
 * `account_undelete`) that must enumerate every actor that ever existed on
 * the account to snapshot names into per-actor audit events. For the
 * acting-actor resolution path — which must never resolve a tombstoned
 * actor — use `query_active_actors_by_account`. For lookups by id, use
 * `query_actor_by_id` instead.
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
 * List **active** (non-tombstoned) actors on an account, ordered by
 * `created_at`.
 *
 * Filters `deleted_at IS NULL` so a soft-deleted actor can never be resolved
 * as the acting actor (and carry its `role_grants` into the role gate). Used
 * by `resolve_acting_actor` to resolve the acting actor for a request: 1
 * actor picks transparently, multiple require an explicit `acting` field on
 * the request payload. The admin/snapshot handlers that legitimately need
 * tombstoned rows stay on the unfiltered `query_actors_by_account`.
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

/**
 * Find an actor by id.
 */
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
 * Whether actor `actor_id` belongs to account `account_id`. A soft-deleted
 * actor still belongs to its account: what this answers is authorship, which
 * outlives the actor's removal.
 *
 * Twin of the Rust `fuz_auth::actor_queries::query_actor_on_account`.
 *
 * @param deps - query dependencies
 * @param actor_id - the actor
 * @param account_id - the account
 * @returns whether the actor is the account's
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
 * Create an account and its actor in a single operation.
 *
 * The account gets one actor, named for the username; an account may host
 * more actors, added later.
 *
 * @param deps - query dependencies
 * @param input - the account fields
 * @returns the created account and actor
 * @mutates `account` and `actor` tables - inserts one row in each
 */
export const query_create_account_with_actor = async (
	deps: QueryDeps,
	input: CreateAccountInput
): Promise<{ account: Account; actor: Actor }> => {
	const account = await query_create_account(deps, input);
	const actor = await query_create_actor(deps, account.id, input.username);
	return { account, actor };
};

/**
 * `ROLE_GRANT_COLUMNS` minus the revocation + provenance columns — the
 * active-grant summary the admin listing projects (`RoleGrantWithActorId`).
 */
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

/** Options for `query_admin_account_list`. */
export interface AdminAccountListOptions {
	/**
	 * Max accounts to return. Defaults to `ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT`
	 * when omitted; pass `null` explicitly to disable the limit (unbounded
	 * fetch — for trusted internal callers / scripts; the RPC schema bounds
	 * wire callers to `[1, ADMIN_ACCOUNT_LIST_LIMIT_MAX]`).
	 */
	limit?: number | null;
	/** Pagination offset. Defaults to 0. */
	offset?: number | null;
	/**
	 * Include soft-deleted (tombstoned) accounts. Defaults to `false` —
	 * the listing shows active accounts only, matching auth resolution.
	 * Set `true` for the admin UI's "show deleted" view, which offers
	 * reactivation via `account_undelete`.
	 */
	include_deleted?: boolean | null;
}

/**
 * List accounts with their actors, active role_grants, and pending inbound
 * role_grant offers for admin display.
 *
 * Pages the accounts query (one round-trip), then fans out three parallel
 * lookups scoped to the page's `account_ids` (one round-trip). The role_grants
 * and offers queries use a subquery on `actor.account_id` so the page bound
 * pushes through to the DB without round-tripping `actor.id`s back to the
 * application. Pending offers surface the "offer pending — awaiting
 * acceptance" UX; `message` is intentionally excluded (cross-admin
 * visibility of grantor notes would expand beyond what the audit log
 * discloses).
 *
 * Every list is ordered as the Rust spine orders it, on data keys rather than
 * the random `id` alone: accounts by `created_at, username`, each entry's
 * role_grants by `created_at, role, scope_id`, its pending offers by
 * `expires_at, role, scope_id` (`id` last, for a tie no data key breaks). The
 * order is deterministic on each engine, so rows written in one transaction
 * (one `created_at`) list stably. Two backends holding the same rows list
 * them alike only under the same text collation: a bytewise compare (pglet)
 * and a locale one (Postgres `en_US.UTF-8`, which passes over `_` and `-` at
 * first) can order the text keys differently.
 *
 * @param deps - query dependencies
 * @param options - optional `{limit, offset}`. Default limit is
 *   `ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT`; pass `limit: null` to disable.
 * @returns admin account entries sorted by creation date (oldest first)
 */
export const query_admin_account_list = async (
	deps: QueryDeps,
	options?: AdminAccountListOptions
): Promise<Array<AdminAccountEntryJson>> => {
	const limit =
		options?.limit === null ? null : (options?.limit ?? ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT);
	const offset = options?.offset ?? 0;
	// Active-only by default; the admin UI's "show deleted" view passes
	// `include_deleted` to surface tombstoned rows for reactivation.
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

	// Index actors by account_id, the first one winning: actors arrive in
	// `created_at, name, id` order, so an account's row carries its oldest actor
	// (and that actor's grants). Multi-actor TODO: an account hosting more
	// than one actor shows only that one — when multi-actor lands, the admin
	// row shape must change from "account → one actor" to "account →
	// Array<Actor>" (or split into a separate per-actor row). The JSON shape
	// change will ripple into the admin UI; bundle that with the multi-actor
	// session-actor-selector work.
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
