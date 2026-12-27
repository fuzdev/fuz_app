/**
 * Queries over `role_grant`: a revocable grant of a role to an actor, global or
 * at one scope, with an optional expiry.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';

import type { QueryDeps } from '../db/query_deps.ts';
import type { RoleGrant, CreateRoleGrantInput } from './account_schema.ts';
import { assert_row } from '../db/assert_row.ts';
import { columns_sql, iso8601_timestamp_expr, qualify_columns } from '../db/sql_columns.ts';
import {
	ROLE_GRANT_OFFER_COLUMNS,
	ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN,
	ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID,
	ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT
} from './role_grant_offer_sql.ts';
import type { SupersededOffer } from './role_grant_offer_schema.ts';
import {
	offer_pending_predicate,
	role_grant_active_sql,
	role_grant_live_sql
} from './role_grant_sql.ts';

/**
 * The full `role_grant` column set, named explicitly so a row read fails loud
 * on schema drift (`ACCOUNT_COLUMNS` in `auth/account_queries.ts` has the
 * reason). Keep in sync with `RoleGrant` and the `role_grant` migration
 * chain in `auth/migrations.ts`.
 */
export const ROLE_GRANT_COLUMNS = [
	'id',
	'actor_id',
	'role',
	'scope_kind',
	'scope_id',
	'created_at',
	'expires_at',
	'revoked_at',
	'revoked_by',
	'revoked_reason',
	'granted_by',
	'source_offer_id'
] as const satisfies ReadonlyArray<keyof RoleGrant>;

/** The `role_grant` timestamp override. Every read that uses it is on the bare table. */
const role_grant_expr = iso8601_timestamp_expr(ROLE_GRANT_COLUMNS, [
	'created_at',
	'expires_at',
	'revoked_at'
])('');

/**
 * The first half of every scope lock's key (`scope_advisory_lock_key`): the
 * ASCII of `fuzs`. Reserved for scope locks — no other lock in the spine takes it.
 *
 * Two-`int4` keys, `pg_advisory_xact_lock(int4, int4)`, sit a key space apart
 * from the single `bigint` key the migration runner takes (`pg_locks.objsubid`
 * 2 against 1), and this half differs from the purge lock's
 * (`ACCOUNT_PURGE_ADVISORY_LOCK_KEY`, `fuz_`), so a scope lock meets neither.
 * Twin of the Rust `fuz_auth::role_grant_offer_queries::SCOPE_ADVISORY_LOCK_CLASS`.
 */
export const SCOPE_ADVISORY_LOCK_CLASS = 0x6675_7a73;

/**
 * The advisory lock key of `scope_id`, the `(int4, int4)` pair
 * `pg_advisory_xact_lock` takes: `SCOPE_ADVISORY_LOCK_CLASS`, then the UUID's
 * four big-endian 32-bit words folded by XOR into one signed `int4`.
 *
 * Every word counts — a UUIDv7 leads with its timestamp, so a prefix would put
 * the scopes made in one millisecond on one key. Two scopes can still share a
 * key; they then take turns, which costs a wait and nothing else. Twin of the
 * Rust `fuz_auth::role_grant_offer_queries::scope_advisory_lock_key`, pinned on
 * both sides by the same vectors.
 *
 * @throws Error if `scope_id` is not a UUID's 32 hex digits
 */
export const scope_advisory_lock_key = (scope_id: Uuid): [number, number] => {
	const hex = scope_id.replaceAll('-', '');
	if (!/^[0-9a-f]{32}$/i.test(hex)) {
		throw new Error(`scope lock key: not a UUID: ${scope_id}`);
	}
	let folded = 0;
	for (let i = 0; i < 32; i += 8) {
		folded ^= Number.parseInt(hex.slice(i, i + 8), 16);
	}
	return [SCOPE_ADVISORY_LOCK_CLASS, folded];
};

/**
 * Take `scope_id`'s scope lock shared, until the transaction ends.
 *
 * The lock orders a scope's teardown against every write that brings a grant
 * or an offer into the scope: `query_role_grant_revoke_for_scope` takes it
 * exclusive as its first statement, and the scoped writes take it shared —
 * `query_create_role_grant` and `query_role_grant_offer_create` first thing,
 * `query_accept_offer` after its unlocked head read, before any row, and the
 * `role_grant_offer_create` and `role_grant_assign` handlers before the
 * consumer's authorizer runs. A write that reads its scope after the
 * lock sees a teardown that committed first, and one holding the lock makes a
 * teardown wait and then end what it wrote. Writers take turns with a
 * teardown only, not with each other. Re-entrant: a second take in one
 * transaction is free.
 *
 * Use it on a consumer path that reads its own scope row and then brings
 * something into the scope (an invite accept, a join decision): the lock, then
 * the read.
 *
 * Take it first, holding no row. The teardown holds it while it waits on offer
 * and grant rows and on whatever its consumer's scope delete cascades into (an
 * invite or a request at the scope), so a transaction that waits on it holding
 * one of those can deadlock. The scope id may come from an unlocked read of a
 * column that never changes, as the accept's head read does.
 *
 * The one exception is a scope the transaction created itself and has not
 * committed: no teardown can reach a scope before it commits, so a create that
 * inserts its scope row and then grants its creator there is fine. A row
 * inserted at an existing scope is no exception: its foreign key holds the
 * scope row a teardown deletes.
 *
 * A transaction never takes two scope locks here; one that must should take
 * them in key order. Twin of the Rust
 * `fuz_auth::role_grant_offer_queries::query_scope_lock_shared`.
 *
 * @param deps - query dependencies (must be the writing transaction)
 */
export const query_scope_lock_shared = async (deps: QueryDeps, scope_id: Uuid): Promise<void> => {
	await deps.db.query('SELECT pg_advisory_xact_lock_shared($1, $2)', [
		...scope_advisory_lock_key(scope_id)
	]);
};

/**
 * Take `scope_id`'s scope lock exclusive, until the transaction ends: every
 * scoped write (`query_scope_lock_shared`) waits until then, and this waits for
 * every one in flight.
 *
 * `query_role_grant_revoke_for_scope` takes it as its first statement, and
 * `cell_delete` before it soft-deletes a cell, since any cell may be a scope
 * (`create_cell_scope_kind`). A consumer's teardown that must hold the lock
 * before that — to read or lock its own scope row first — takes it here,
 * holding no row, then calls the cascade, which takes it again, free. Never
 * take it after taking it shared in the same transaction: two shared holders
 * that both upgrade deadlock. Twin of the Rust
 * `fuz_auth::role_grant_offer_queries::query_scope_lock_exclusive`.
 *
 * @param deps - query dependencies (must be the teardown's transaction)
 */
export const query_scope_lock_exclusive = async (
	deps: QueryDeps,
	scope_id: Uuid
): Promise<void> => {
	await deps.db.query('SELECT pg_advisory_xact_lock($1, $2)', [
		...scope_advisory_lock_key(scope_id)
	]);
};

/**
 * Grant a role to an actor, or return the active grant the actor already holds
 * of the role and scope.
 *
 * An existing grant is returned as it is: the input's `expires_at`,
 * `granted_by`, and `source_offer_id` are ignored, and the result has no flag
 * for whether a row was inserted. An `expires_at` in the past is not refused:
 * the row is inserted and returned, and confers nothing.
 *
 * An expired but unrevoked row in the slot is first revoked
 * (`revoked_reason = 'expired'`, `revoked_by` null — nobody chose to revoke
 * it), so the fresh grant can take its place. The revoke and the insert are two
 * statements, atomic when the caller runs them in a transaction.
 *
 * A `scope_kind` without a `scope_id`, or the reverse, throws at the
 * `role_grant_scope_kind_paired` CHECK.
 *
 * A scoped grant takes the scope lock shared first, so run it in a transaction
 * that holds no row yet, or that already holds this scope's lock
 * (`query_scope_lock_shared` has why, and the one exception). A caller that
 * checks that the scope is live takes the lock before that read.
 *
 * @mutates `role_grant` table - revokes an expired unrevoked row at `(actor_id, role, scope_kind, scope_id)`, then inserts a row when no active role_grant matches
 */
export const query_create_role_grant = async (
	deps: QueryDeps,
	input: CreateRoleGrantInput
): Promise<RoleGrant> => {
	if (input.scope_id != null) await query_scope_lock_shared(deps, input.scope_id);
	// an expired row still holds the partial unique slot (`revoked_at IS NULL`)
	await deps.db.query(
		`UPDATE role_grant SET revoked_at = NOW(), revoked_by = NULL, revoked_reason = 'expired'
		 WHERE actor_id = $1
		   AND role = $2
		   AND scope_kind IS NOT DISTINCT FROM $3
		   AND scope_id IS NOT DISTINCT FROM $4
		   AND revoked_at IS NULL
		   AND expires_at <= NOW()`,
		[input.actor_id, input.role, input.scope_kind ?? null, input.scope_id ?? null]
	);
	// the target names the partial unique index's expressions
	// (`role_grant_actor_role_scope_active_unique`), which read a null scope as a sentinel
	const inserted = await deps.db.query_one<RoleGrant>(
		`INSERT INTO role_grant (actor_id, role, scope_kind, scope_id, expires_at, granted_by, source_offer_id)
		 VALUES ($1, $2, $3, $4, $5, $6, $7)
		 ON CONFLICT (
		   actor_id,
		   role,
		   COALESCE(scope_kind, '${ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN}'),
		   COALESCE(scope_id, '${ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID}'::uuid)
		 )
		   WHERE revoked_at IS NULL
		 DO NOTHING
		 RETURNING ${columns_sql(ROLE_GRANT_COLUMNS, role_grant_expr)}`,
		[
			input.actor_id,
			input.role,
			input.scope_kind ?? null,
			input.scope_id ?? null,
			input.expires_at?.toISOString() ?? null,
			input.granted_by ?? null,
			input.source_offer_id ?? null
		]
	);
	if (inserted) return inserted;
	// Active role_grant already exists — return it (idempotent grant).
	// `IS NOT DISTINCT FROM`, since `=` would miss a global grant's null scope.
	const existing = await deps.db.query_one<RoleGrant>(
		`SELECT ${columns_sql(ROLE_GRANT_COLUMNS, role_grant_expr)} FROM role_grant
		 WHERE actor_id = $1
		   AND role = $2
		   AND scope_kind IS NOT DISTINCT FROM $3
		   AND scope_id IS NOT DISTINCT FROM $4
		   AND revoked_at IS NULL`,
		[input.actor_id, input.role, input.scope_kind ?? null, input.scope_id ?? null]
	);
	return assert_row(existing, 'idempotent role_grant grant');
};

/**
 * Find a role_grant by id, revoked and expired ones included.
 *
 * Checks no owner: the caller must already have vouched for the id, as
 * `query_accept_offer` has for its offer's `resulting_role_grant_id`.
 */
export const query_role_grant_by_id = async (
	deps: QueryDeps,
	id: Uuid
): Promise<RoleGrant | undefined> =>
	deps.db.query_one<RoleGrant>(
		`SELECT ${columns_sql(ROLE_GRANT_COLUMNS, role_grant_expr)} FROM role_grant WHERE id = $1`,
		[id]
	);

/** What `query_role_grant_find_unrevoked_role_for_actor` finds. */
export interface UnrevokedRoleGrantForActor {
	role: string;
	scope_kind: string | null;
	scope_id: Uuid | null;
	account_id: Uuid;
}

/**
 * The role and scope of an **unrevoked** grant of `actor_id`, expired or not,
 * with the account of the actor.
 *
 * `null` when the grant is missing, already revoked, or another actor's. The
 * actor constraint is the IDOR guard, the same as `query_revoke_role_grant`'s: a
 * caller sees only grants of the actor it names. Whether the actor or its
 * account is soft-deleted is not checked.
 */
export const query_role_grant_find_unrevoked_role_for_actor = async (
	deps: QueryDeps,
	role_grant_id: string,
	actor_id: string
): Promise<UnrevokedRoleGrantForActor | null> => {
	// one statement, so the actor can't be deleted between the guard and the account read
	const row = await deps.db.query_one<UnrevokedRoleGrantForActor>(
		`SELECT role_grant.role, role_grant.scope_kind, role_grant.scope_id, actor.account_id
		   FROM role_grant
		   JOIN actor ON actor.id = role_grant.actor_id
		  WHERE role_grant.id = $1 AND role_grant.actor_id = $2 AND role_grant.revoked_at IS NULL`,
		[role_grant_id, actor_id]
	);
	return row ?? null;
};

/**
 * Find all active (non-revoked, non-expired) role_grants for an actor, oldest
 * first, grants of one instant (bootstrap's keeper and admin) by role, scope
 * and id — the admin account find's order, and the Rust twin's.
 *
 * Doesn't check that the actor and its account are live, and a soft delete keeps
 * their grants, so call it for an actor already resolved as live.
 */
export const query_role_grant_find_active_for_actor = async (
	deps: QueryDeps,
	actor_id: string
): Promise<Array<RoleGrant>> => {
	return deps.db.query<RoleGrant>(
		`SELECT ${columns_sql(ROLE_GRANT_COLUMNS, role_grant_expr)} FROM role_grant
		 WHERE actor_id = $1
		   AND ${role_grant_active_sql('')}
		 ORDER BY role_grant.created_at, role_grant.role, role_grant.scope_id, role_grant.id`,
		[actor_id]
	);
};

/**
 * Lock the role grants named by `ids` and return the ids still standing, in id
 * order: the pre-commit reconfirm of a request's role snapshot
 * (`confirm_role_grants_active`).
 *
 * A grant stands while it is active. One that `self_actor_id` revoked in this
 * transaction stands too: the request's own revoke of a grant it was authorized
 * on (an admin revoking their own grant, a self-service disable) is not a revoke
 * it raced. It is told by `revoked_at = NOW()`, the transaction's start, so the
 * same actor's revoke in another transaction doesn't stand, unless both began in
 * the same microsecond.
 *
 * `FOR SHARE`, not `FOR KEY SHARE`: a revoke writes the non-key `revoked_at`,
 * which takes `FOR NO KEY UPDATE`, and only `FOR SHARE` conflicts with that.
 * So a revoke in flight makes this wait for its commit, and a revoked row then
 * drops out of the predicate; once taken, the lock keeps a revoke out until
 * the caller's transaction ends. One statement in id order. A handler that
 * already holds grant rows (a revoke, a scope teardown) can still meet another
 * such request here in opposite orders; Postgres ends one (`40P01`), answered
 * 503. Run it last in a transaction, after every account and offer lock —
 * grants come last in the class order. Expiry is judged at `NOW()`, the
 * transaction's start. Twin of the Rust
 * `fuz_auth::actor_queries::query_role_grant_lock_active`.
 *
 * @param deps - query dependencies (the transaction whose commit the grants must outlive)
 * @mutates `role_grant` rows - share-locks the standing rows for the transaction
 */
export const query_role_grant_lock_active = async (
	deps: QueryDeps,
	ids: ReadonlyArray<Uuid>,
	self_actor_id: Uuid
): Promise<Array<Uuid>> => {
	const rows = await deps.db.query<{ id: Uuid }>(
		`SELECT id FROM role_grant
		 WHERE id = ANY($1::uuid[])
		   AND ((${role_grant_active_sql('')}) OR (revoked_by = $2::uuid AND revoked_at = NOW()))
		 ORDER BY id
		 FOR SHARE`,
		[ids, self_actor_id]
	);
	return rows.map((row) => row.id);
};

/**
 * Whether any actor of `account_id` holds an active global grant of `role`,
 * **counting a soft-deleted account or actor**.
 *
 * For a guard that protects the holder: the keeper must read as present even
 * when its account or actor is tombstoned, since removing it would brick keeper
 * and daemon auth with no in-band recovery. A gate that admits by role reads
 * `query_account_has_active_global_role` instead: this one would admit an
 * account through a removed actor's grant.
 */
export const query_account_has_global_role = async (
	deps: QueryDeps,
	account_id: string,
	role: string
): Promise<boolean> => {
	const row = await deps.db.query_one<{ exists: boolean }>(
		`SELECT EXISTS(
			SELECT 1 FROM role_grant
			WHERE actor_id IN (SELECT id FROM actor WHERE account_id = $1)
			  AND role = $2
			  AND scope_id IS NULL
			  AND ${role_grant_active_sql('')}
		 ) AS exists`,
		[account_id, role]
	);
	return row?.exists ?? false;
};

/**
 * Whether `account_id` is live and any live actor of it holds an active global
 * grant of `role`.
 *
 * A soft delete revokes no grant, so the `deleted_at` filters are what keep a
 * removed admin from reading as one. A last-admin guard asks this of its target,
 * since `query_count_active_accounts_with_global_role_locked` counts by the same
 * rule: with the unconditional `query_account_has_global_role`, removing an
 * already tombstoned admin could be refused as removing the last one.
 */
export const query_account_has_active_global_role = async (
	deps: QueryDeps,
	account_id: string,
	role: string
): Promise<boolean> => {
	const row = await deps.db.query_one<{ exists: boolean }>(
		`SELECT EXISTS(
			SELECT 1 FROM role_grant rg
			JOIN actor act ON act.id = rg.actor_id
			JOIN account a ON a.id = act.account_id
			WHERE a.id = $1
			  AND rg.role = $2
			  AND rg.scope_id IS NULL
			  AND ${role_grant_live_sql('rg', 'act', 'a')}
		 ) AS exists`,
		[account_id, role]
	);
	return row?.exists ?? false;
};

/**
 * Whether an admin's revoke of `account_id`'s global `role` still stands — the
 * check that keeps the self-service toggle from re-granting what an admin took
 * away (`self_service_role_set`).
 *
 * True when some actor of the account had a global grant of `role` revoked by
 * an actor **outside** the account, and no global grant of `role` was created
 * on the account since that revoke by anyone outside it. Keyed by account, so
 * a second actor can't sidestep an admin's revoke of the first's grant. Read
 * as transitions, not the latest row: a self grant and self revoke after the
 * admin's revoke clear nothing.
 *
 * - A revoke with a null `revoked_by`, such as an expiry's, never stands.
 * - A revoker purged since leaves a dangling `revoked_by` that matches no
 *   actor of the account, so the revoke still stands — fail closed.
 * - A later grant from outside the account clears it (`role_grant_assign`, an
 *   accepted offer), and so does one with no grantor (bootstrap, CLI, seed). A
 *   grant made in the same instant as the revoke counts as later.
 *
 * Unlocked: the toggle holds the account row (`query_account_lock_live`), which
 * an admin's revoke, an assign, and an accept take too. Twin of the Rust
 * `query_account_global_role_revoke_stands`.
 */
export const query_account_global_role_revoke_stands = async (
	deps: QueryDeps,
	account_id: Uuid,
	role: string
): Promise<boolean> => {
	const row = await deps.db.query_one<{ revoked: boolean }>(
		`SELECT EXISTS (
			SELECT 1 FROM role_grant r
			JOIN actor ra ON ra.id = r.actor_id
			WHERE ra.account_id = $1
			  AND r.role = $2
			  AND r.scope_id IS NULL
			  AND r.revoked_at IS NOT NULL
			  AND r.revoked_by IS NOT NULL
			  AND NOT EXISTS (SELECT 1 FROM actor own WHERE own.id = r.revoked_by AND own.account_id = $1)
			  AND NOT EXISTS (
				SELECT 1 FROM role_grant g
				JOIN actor ga ON ga.id = g.actor_id
				WHERE ga.account_id = $1
				  AND g.role = $2
				  AND g.scope_id IS NULL
				  AND g.created_at >= r.revoked_at
				  AND (g.granted_by IS NULL
				       OR NOT EXISTS (SELECT 1 FROM actor own WHERE own.id = g.granted_by AND own.account_id = $1))
			  )
		 ) AS revoked`,
		[account_id, role]
	);
	return row?.revoked ?? false;
};

/**
 * The unrevoked grants of `actor_id` in any of `roles`, expired ones included,
 * at any scope, in id order — what an admin's revoke of a
 * `RoleSpec.revoked_with` anchor revokes with it.
 *
 * Unlocked: the revoke holds the revokee's account row
 * (`query_account_lock_for_revoke`), and each grant read here is then revoked
 * through `query_revoke_role_grant`, whose update re-checks it. Twin of the
 * Rust `query_role_grant_find_unrevoked_for_actor_roles`.
 */
export const query_role_grant_find_unrevoked_for_actor_roles = async (
	deps: QueryDeps,
	actor_id: Uuid,
	roles: ReadonlyArray<string>
): Promise<Array<{ id: Uuid; scope_id: Uuid | null }>> => {
	if (roles.length === 0) return [];
	return deps.db.query<{ id: Uuid; scope_id: Uuid | null }>(
		`SELECT id, scope_id FROM role_grant
		 WHERE actor_id = $1 AND role = ANY($2) AND revoked_at IS NULL
		 ORDER BY id`,
		[actor_id, roles]
	);
};

/**
 * Whether `actor_id` holds an active **global** grant of `role`, with the actor
 * and its account both live.
 *
 * The live read an authorizer makes when it must not trust the role grants
 * the dispatcher loaded for the request, as a room authorizer inside its
 * reserve window (`actions/room_actions.ts`). Another actor of the same account
 * holding the role doesn't count. Twin of the Rust
 * `query_actor_has_any_active_global_role` for one role.
 */
export const query_actor_has_active_global_role = async (
	deps: QueryDeps,
	actor_id: Uuid,
	role: string
): Promise<boolean> => {
	const row = await deps.db.query_one<{ exists: boolean }>(
		`SELECT EXISTS(
			SELECT 1 FROM role_grant rg
			JOIN actor act ON act.id = rg.actor_id
			JOIN account a ON a.id = act.account_id
			WHERE act.id = $1
			  AND rg.role = $2
			  AND rg.scope_id IS NULL
			  AND ${role_grant_live_sql('rg', 'act', 'a')}
		 ) AS exists`,
		[actor_id, role]
	);
	return row?.exists ?? false;
};

/**
 * Count the live accounts with a live actor holding an active global grant of
 * `role`, and **lock** every `role_grant`, `actor`, and `account` row counted,
 * until the transaction ends.
 *
 * The count behind the last-admin guards. A soft delete revokes no grant, so
 * counting tombstoned holders would let the last usable admin be removed.
 *
 * Run it inside the transaction that does the removal, before taking any row of
 * the target's, and again once the target's account row is held: whether the
 * target is an admin is read unlocked, so an accept can make it one in between.
 * `docs/security.md` §Last-admin guard has the protocol, and the deadlock that is
 * left (one transaction rolls back whole).
 *
 * The lock is `FOR NO KEY UPDATE`. It conflicts with another guard and with
 * every write that lowers the count, so of two guards racing to remove the last
 * two admins, the second waits, re-reads, and no longer counts the one removed.
 * It doesn't conflict with a foreign key's `FOR KEY SHARE`, whose write only adds
 * a reference and never lowers the count.
 *
 * The rows are locked as the sort returns them, by account, then actor, then
 * grant id, the id order `docs/security.md` §Row Locks requires. Twin of the
 * Rust `query_count_active_accounts_with_global_role_locked`.
 *
 * @param exclude_role_grant_id - a grant to leave out of the count, the one being revoked. It is still locked, and an account holding the role through another grant still counts
 */
export const query_count_active_accounts_with_global_role_locked = async (
	deps: QueryDeps,
	role: string,
	exclude_role_grant_id: Uuid | null = null
): Promise<number> => {
	// A locking clause refuses an aggregate, so the rows come back and are
	// counted here. The excluded grant is dropped in code, not SQL: filtering it in the
	// WHERE would leave it unlocked, and two cross-revokes (each locking only the
	// other's grant, then updating it) would deadlock instead of serializing
	const rows = await deps.db.query<{ account_id: Uuid; role_grant_id: Uuid }>(
		`SELECT a.id AS account_id, rg.id AS role_grant_id
		 FROM account a
		 JOIN actor act ON act.account_id = a.id
		 JOIN role_grant rg ON rg.actor_id = act.id
		 WHERE rg.role = $1
		   AND rg.scope_id IS NULL
		   AND ${role_grant_live_sql('rg', 'act', 'a')}
		 ORDER BY a.id, act.id, rg.id
		 FOR NO KEY UPDATE`,
		[role]
	);
	const account_ids: Set<Uuid> = new Set();
	for (const row of rows) {
		if (row.role_grant_id !== exclude_role_grant_id) account_ids.add(row.account_id);
	}
	return account_ids.size;
};

/**
 * The id of a live account with a live actor holding an active **global** grant of
 * `role`: the lowest account id when several do, `null` when none does.
 *
 * It resolves an identity (such as the daemon token's keeper), so a tombstoned holder
 * doesn't count, unlike in `query_account_has_global_role`.
 */
export const query_role_grant_find_account_id_for_role = async (
	deps: QueryDeps,
	role: string
): Promise<string | null> => {
	const row = await deps.db.query_one<{ account_id: string }>(
		`SELECT a.id AS account_id
		 FROM role_grant p
		 JOIN actor act ON act.id = p.actor_id
		 JOIN account a ON a.id = act.account_id
		 WHERE p.role = $1
		   AND p.scope_id IS NULL
		   AND ${role_grant_live_sql('p', 'act', 'a')}
		 ORDER BY a.id ASC
		 LIMIT 1`,
		[role]
	);
	return row?.account_id ?? null;
};

/** What `query_role_grant_revoke_for_scope` ended. */
export interface RevokeForScopeResult {
	/**
	 * One entry per role_grant revoked by this call, in id order, expired ones
	 * included. `actor_id` and `account_id` are the revokee's. Empty when the
	 * scope had no unrevoked role_grant.
	 */
	revoked: Array<{
		role_grant_id: Uuid;
		role: string;
		scope_kind: string | null;
		scope_id: Uuid;
		actor_id: Uuid;
		account_id: Uuid;
	}>;
	/**
	 * Every offer superseded by this call, oldest first, whether or not a grant
	 * was revoked. A scope teardown tells no one: no
	 * `role_grant_offer_supersede` notification carries `scope_destroyed`.
	 */
	superseded_offers: Array<SupersededOffer>;
}

/**
 * Revoke every unrevoked role_grant bound to a scope, expired ones included, and
 * supersede every pending offer at the scope, whatever their roles.
 *
 * Call it from a consumer's parent-scope delete handler (e.g., classroom
 * deletion): `role_grant.scope_id` and `role_grant_offer.scope_id` are polymorphic
 * with no FK constraint by design, so deleting the parent row alone would leave
 * its role_grants and offers behind. The caller writes the audit rows
 * (`emit_scope_teardown_audits`).
 *
 * Its first statement takes the scope lock exclusive
 * (`query_scope_lock_exclusive`). Call it before the transaction touches the
 * scope row or any other row a writer's authorizer locks, or take that lock
 * first: a teardown holding such a row while it waits here on a writer that
 * waits on that row deadlocks.
 *
 * An offer written at the scope after its offers are locked, by a writer that
 * skipped the scope lock, is left pending.
 *
 * @param revoked_by - the actor performing the cascade, stamped on `role_grant.revoked_by`
 * @param reason - stamped on `role_grant.revoked_reason`, such as `ROLE_GRANT_SCOPE_DESTROYED_REASON`. Pass `emit_scope_teardown_audits` the same one
 * @mutates `role_grant` table - sets `revoked_at`/`revoked_by`/`revoked_reason` on every unrevoked row at `scope_id`
 * @mutates `role_grant_offer` table - stamps `superseded_at` on the pending rows it locked at `scope_id`
 */
export const query_role_grant_revoke_for_scope = async (
	deps: QueryDeps,
	scope_id: Uuid,
	revoked_by: Uuid | null,
	reason?: string | null
): Promise<RevokeForScopeResult> => {
	// The scope lock first, holding nothing: every scoped writer holds it
	// shared until its commit, and none waits here holding a row we lock next.
	await query_scope_lock_exclusive(deps, scope_id);
	// The scope's pending offers first, in id order — before the grants, for
	// the reason `query_revoke_role_grant` locks its offers before its grant.
	const at_scope = `scope_id = $1 AND ${offer_pending_predicate('')}`;
	const locked_ids = (
		await deps.db.query<{ id: Uuid }>(
			`SELECT id FROM role_grant_offer WHERE ${at_scope} ORDER BY id FOR UPDATE`,
			[scope_id]
		)
	).map((row) => row.id);
	// The grants are locked in id order (the subselect) whatever plan the UPDATE
	// takes, and returned in id order, so the teardown's audit rows come in one
	// order on both twins.
	const revoked = await deps.db.query<{
		role_grant_id: Uuid;
		role: string;
		scope_kind: string | null;
		scope_id: Uuid;
		actor_id: Uuid;
		account_id: Uuid;
	}>(
		`WITH updated AS (
			UPDATE role_grant
			SET revoked_at = NOW(), revoked_by = $2, revoked_reason = $3
			WHERE id IN (
				SELECT id FROM role_grant
				WHERE scope_id = $1 AND revoked_at IS NULL
				ORDER BY id FOR UPDATE
			) AND scope_id = $1 AND revoked_at IS NULL
			RETURNING id, role, scope_kind, scope_id, actor_id
		)
		SELECT u.id AS role_grant_id, u.role, u.scope_kind, u.scope_id, u.actor_id, a.account_id
		FROM updated u
		JOIN actor a ON a.id = u.actor_id
		ORDER BY u.id`,
		[scope_id, revoked_by ?? null, reason ?? null]
	);
	// Every supersede here is caused by the scope's deletion, so an offer
	// matching a revoked role_grant is not told apart.
	const superseded_offers = await deps.db.query<SupersededOffer>(
		`WITH updated AS (
			UPDATE role_grant_offer o
			SET superseded_at = NOW()
			WHERE o.id = ANY($2) AND o.scope_id = $1 AND ${offer_pending_predicate('o')}
			-- raw columns; the outer grantor select formats them
			RETURNING ${qualify_columns(ROLE_GRANT_OFFER_COLUMNS, 'o')}
		)
		${ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT}`,
		[scope_id, locked_ids]
	);
	return { revoked, superseded_offers };
};
