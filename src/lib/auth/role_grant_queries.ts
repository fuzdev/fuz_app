/**
 * Role grant database queries.
 *
 * Role grants are time-bounded, revocable grants of a role to an actor.
 * The system is safe by default — no role_grant, no capability.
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
} from './role_grant_offer_ddl.ts';
import type { SupersededOffer } from './role_grant_offer_schema.ts';
import {
	offer_pending_predicate,
	role_grant_active_sql,
	role_grant_live_sql
} from './role_grant_sql.ts';

/**
 * The full `role_grant` column set, named explicitly so a row read fails loud
 * on schema drift (see `ACCOUNT_COLUMNS` in `auth/account_queries.ts` for the
 * outage class). Column order follows `RoleGrant` — the frozen `fuz_auth` v0
 * body plus the appended `scope_kind` / `scope_id` / `revoked_reason` /
 * `source_offer_id` columns. Keep in sync with `RoleGrant` and the
 * `role_grant` migration chain in `auth/auth_ddl.ts`.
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

/**
 * The `role_grant` timestamp override; every read here is on the bare table.
 * `created_at` / `expires_at` ride `RoleGrantSummaryJson` (twin of the
 * spine's `role_grant_summary_columns`); `revoked_at` is what
 * `is_role_grant_active` reads.
 */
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
 * The advisory lock key of `scope_id`: `SCOPE_ADVISORY_LOCK_CLASS`, then the
 * UUID's four big-endian 32-bit words folded by XOR into one signed `int4`.
 *
 * Every word counts — a UUIDv7 leads with its timestamp, so a prefix would put
 * the scopes made in one millisecond on one key. Two scopes can still share a
 * key; they then take turns, which costs a wait and nothing else. Twin of the
 * Rust `fuz_auth::role_grant_offer_queries::scope_advisory_lock_key`, pinned on
 * both sides by the same vectors.
 *
 * @param scope_id - the scope
 * @returns the `(int4, int4)` pair `pg_advisory_xact_lock` takes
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
 * consumer's authorizer runs. The review verbs (`cell_review`,
 * `cell_proposal_review`) take their governing root's lock shared before they
 * re-read their authority (`reconfirm_review_authority`), so a teardown of
 * the root and a review take turns. A write that reads its scope after the
 * lock sees a teardown that committed first, and one holding the lock makes a
 * teardown wait and then end what it wrote. Writers take turns with a
 * teardown only, not with each other. Re-entrant: a second take in one
 * transaction is free.
 *
 * Take it first, holding no row: the teardown holds it while it waits on offer
 * and grant rows and on whatever its consumer's scope delete cascades into (an
 * invite or a request at the scope), so a transaction that waits on it holding
 * one of those deadlocks. The one exception is a scope the transaction created
 * itself and has not committed: no teardown can reach a scope before it
 * commits, so a create that inserts its scope row and then grants its creator
 * there is fine. A row inserted at an existing scope is no exception: its
 * foreign key holds the scope row a teardown deletes. The scope id may come
 * from an unlocked read of a column that never changes, as the accept's head
 * read does. Use it on a consumer path that reads its own scope row and then
 * brings something into the scope (an invite accept, a join decision): the
 * lock, then the read. A transaction never takes two scope locks here; one
 * that must should take them in key order. Twin of the Rust
 * `fuz_auth::role_grant_offer_queries::query_scope_lock_shared`.
 *
 * @param deps - query dependencies (must be the writing transaction)
 * @param scope_id - the scope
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
 * `cell_delete` before it soft-deletes a cell (any cell may be a scope,
 * `create_cell_scope_kind`) and tears a cell-backed scope down. A consumer's teardown that must hold the lock
 * before that — to read or lock its own scope row first — takes it here,
 * holding no row, then calls the cascade (which takes it again, free) — never
 * after taking it shared in the same transaction: two shared holders that both
 * upgrade deadlock. Twin of the Rust
 * `fuz_auth::role_grant_offer_queries::query_scope_lock_exclusive`.
 *
 * @param deps - query dependencies (must be the teardown's transaction)
 * @param scope_id - the scope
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
 * Grant a role_grant to an actor.
 * Idempotent — if an active (unrevoked and unexpired) role_grant already
 * exists for this actor, role, and scope, returns it instead of creating a
 * duplicate. An expired but unrevoked row in the slot is first revoked
 * (`revoked_reason = 'expired'`, `revoked_by` null — nobody chose to revoke
 * it) so the fresh grant can take its place; returning the expired row would
 * report a grant that confers nothing. The revoke and the insert are two
 * statements, atomic when the caller runs them in a transaction (the action
 * and offer-accept paths do).
 *
 * The `ON CONFLICT` target and the fallback `SELECT` both collapse `NULL`
 * scopes via the same sentinel + index-side `'GLOBAL'` token used by the
 * partial unique index (`role_grant_actor_role_scope_active_unique`). The
 * `IS NOT DISTINCT FROM` form on the fallback is deliberate — plain `=`
 * would miss the NULL-scope case where the conflict fired.
 *
 * `scope_kind` is paired-null with `scope_id` per the
 * `role_grant_scope_kind_paired` CHECK; mismatched pairs raise at the DB
 * layer rather than producing silent rows.
 *
 * A scoped grant takes the scope lock shared first (`query_scope_lock_shared`),
 * so a teardown of the scope (`query_role_grant_revoke_for_scope`) in flight
 * is waited for, and one that starts after it waits for this transaction and
 * then revokes the grant. Run it inside the caller's transaction, holding no
 * row (a scope it created itself and has not committed aside) unless the
 * transaction already holds this scope's lock (the lock's rule; a re-take is
 * free); a caller that judged the scope live takes the lock before that read.
 *
 * @param deps - query dependencies
 * @param input - the role_grant fields
 * @returns the created or existing active role_grant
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
 * Find a role_grant by id, regardless of revoked / expired state.
 *
 * Unscoped by design — the one caller is `query_accept_offer`'s race-loser
 * path, which resolves an already-accepted offer's `resulting_role_grant_id`
 * (a row the offer's own IDOR guard has already vouched for). Authority
 * checks stay at the call site.
 */
export const query_role_grant_by_id = async (
	deps: QueryDeps,
	id: Uuid
): Promise<RoleGrant | undefined> =>
	deps.db.query_one<RoleGrant>(
		`SELECT ${columns_sql(ROLE_GRANT_COLUMNS, role_grant_expr)} FROM role_grant WHERE id = $1`,
		[id]
	);

/** What `query_role_grant_find_active_role_for_actor` finds. */
export interface ActiveRoleGrantForActor {
	role: string;
	scope_kind: string | null;
	scope_id: Uuid | null;
	account_id: Uuid;
}

/**
 * Look up the role and scope of an active role_grant (constrained to a
 * specific actor) plus the actor's `account_id`.
 *
 * Used by admin routes to inspect the role_grant's role before acting
 * (e.g., enforcing the admin-grant-path gate and the global-`admin` guards on
 * revoke). The actor constraint
 * mirrors `query_revoke_role_grant` so IDOR protection is consistent:
 * a caller can only see role_grants belonging to the target actor.
 *
 * The JOIN to `actor` reads the grant and its actor's account in one
 * statement, so no window opens between the IDOR check and the actor
 * lookup in which the actor row could be deleted. The `account_id`
 * is needed by the audit envelope's `target_account_id` field and the
 * SSE/WS socket-close fan-out targeting.
 *
 * Returns `null` if the role_grant is not found, already revoked, or
 * belongs to a different actor.
 *
 * @param deps - query dependencies
 * @param role_grant_id - the role_grant id to look up
 * @param actor_id - the actor that must own the role_grant
 * @returns `{role, scope_kind, scope_id, account_id}` on a match, or `null`
 */
export const query_role_grant_find_active_role_for_actor = async (
	deps: QueryDeps,
	role_grant_id: string,
	actor_id: string
): Promise<ActiveRoleGrantForActor | null> => {
	const row = await deps.db.query_one<ActiveRoleGrantForActor>(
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
 * and id — the admin account list's order, and the Rust twin's.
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
 * Lock the role grants named by `ids` and return those still standing — the
 * pre-commit reconfirm of a request's role snapshot
 * (`confirm_role_grants_active`). A grant stands while it is active, or once
 * revoked in this transaction by `self_actor_id` — `revoked_by` the acting
 * actor and `revoked_at = NOW()`, the transaction's start, which every revoke
 * writer stamps: the request's own revoke of a grant it was authorized on (an
 * admin revoking their own grant, a self-service disable) is its act, not a
 * revoke it raced. A revoke by the same actor in another transaction carries
 * that transaction's start, so it refuses (but for one begun the same
 * microsecond).
 *
 * `FOR SHARE`, not `FOR KEY SHARE`: a revoke writes the non-key `revoked_at`,
 * which takes `FOR NO KEY UPDATE`, and only `FOR SHARE` conflicts with that.
 * So a revoke in flight makes this wait for its commit, and a revoked row then
 * drops out of the predicate; once taken, the lock keeps a revoke out until
 * the caller's transaction ends. One statement in id order. A handler that
 * already holds grant rows (a revoke, a scope teardown) can still meet another
 * such request here in opposite orders; Postgres ends one (`40P01`), answered
 * 503. Run it last in a transaction, after every account and offer lock —
 * grants come last in the class order. Expiry is judged at `NOW()`, the transaction's start. Twin of
 * the Rust `fuz_auth::actor_queries::query_role_grant_lock_active`.
 *
 * @param deps - query dependencies (the transaction whose commit the grants must outlive)
 * @param ids - the grant ids to lock
 * @param self_actor_id - the acting actor, whose revoke in this transaction leaves a grant standing
 * @returns the ids among `ids` still standing, in id order
 * @mutates `role_grant` rows - share-locks the named rows for the transaction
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
 * Account-grain check: does any actor on `account_id` hold an active
 * global role_grant for `role`?
 *
 * Keyed on the account rather than a single actor — for surfaces with `auth: actor: 'none'`
 * that don't load `auth.role_grants` and can't use the in-memory
 * `has_scoped_role` predicate. Joins `role_grant` → `actor`; matches
 * only global role_grants (`scope_id IS NULL`) since the use case is
 * "is the caller's account broadly admin", not scope-aware.
 *
 * Deliberately **unconditional** — no `deleted_at` filter on the account or the
 * granting actor. This backs the keeper removability guard, where the keeper
 * must read as present *even if* its account or keeper-actor is already
 * tombstoned (deleting it would brick keeper/daemon auth with no in-band
 * recovery). That is the opposite posture from `resolve_keeper_account_id`,
 * which *resolves* the daemon identity and so excludes a tombstoned keeper actor.
 *
 * Fast under the existing `idx_role_grant_actor` index — the inner
 * `actor_id IN (...)` subquery is index-scan, and the outer EXISTS
 * stops at the first match.
 *
 * @param deps - query dependencies
 * @param account_id - the account to check
 * @param role - the role to check for (e.g. `ROLE_ADMIN`)
 * @returns `true` if any actor on the account has an active global role_grant for `role`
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
 * Like `query_account_has_global_role`, but only counts the grant when the
 * **account and the granting actor are both active** (`deleted_at IS NULL`).
 * Used by the last-admin branch of the removability guard: a soft-deleted admin
 * can't log in and is excluded from `query_count_active_accounts_with_global_role_locked`,
 * so the guard must use the same active predicate when testing whether the
 * *target* is an admin — otherwise removing an already-tombstoned admin is
 * falsely blocked as `cannot_delete_last_admin`. Soft-delete does **not** revoke
 * `role_grant` rows (it's reversible), so the actor join filters `deleted_at IS
 * NULL` too: a grant held only by a tombstoned actor must not keep the account
 * reading as an admin (the same tombstone-exclusion the acting-actor resolution
 * applies). The keeper branch deliberately uses the unconditional
 * `query_account_has_global_role` (a keeper is never removable regardless of
 * tombstone state).
 *
 * @param deps - query dependencies
 * @param account_id - the account to check
 * @param role - the role to check for (e.g. `ROLE_ADMIN`)
 * @returns `true` if the account is active and any of its actors holds an active global `role` grant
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
 * - An expiry (`revoked_by` null) never stands, nor a revoke by the account's
 *   own actor (a self-disable).
 * - A revoker purged since leaves a dangling `revoked_by` that matches no
 *   actor of the account, so the revoke still stands — fail closed.
 * - A later grant by an admin (`role_grant_assign`, an accepted offer) clears
 *   it, and so does one with no grantor (bootstrap, CLI, seed); a self grant
 *   doesn't. A grant made in the same instant as the revoke counts as later.
 *
 * Reads the provenance stamps (`revoked_by`, `granted_by`) for an
 * authorization decision — the one reader of them that authorizes
 * (`docs/security.md`). Unlocked: the toggle holds the account row
 * (`query_account_lock_live`), which every writer that ends or re-confers the
 * account's grants takes too. Twin of the Rust
 * `query_account_global_role_revoke_stands`.
 *
 * @param deps - query dependencies
 * @param account_id - the account to check
 * @param role - the role to check
 * @returns `true` if an admin's revoke of the account's global `role` stands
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
 * The unrevoked grants of `actor_id` in any of `roles`, at any scope, in id
 * order — what an admin's revoke of a `RoleSpec.revoked_with` anchor revokes
 * with it.
 *
 * Unlocked: the revoke holds the revokee's account row
 * (`query_account_lock_for_revoke`), and each grant read here is then revoked
 * through `query_revoke_role_grant`, whose update re-checks it. Twin of the
 * Rust `query_role_grant_list_unrevoked_for_actor_roles`.
 *
 * @param deps - query dependencies
 * @param actor_id - the revokee actor
 * @param roles - the dependent roles
 * @returns each grant's id and scope
 */
export const query_role_grant_list_unrevoked_for_actor_roles = async (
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
 * Actor-grain check: does `actor_id` hold an active **global** role_grant for
 * `role`, with the actor and its account both active (`deleted_at IS NULL`)?
 *
 * The live read an authorizer makes when it must not trust the role grants
 * the dispatcher loaded for the request — a room authorizer reads inside its
 * reserve window (`actions/room_actions.ts`). Keyed on the acting actor, not
 * the account: another actor of the same account holding the role doesn't
 * count. Twin of the Rust `query_active_actor_holds_any_global_role` for one
 * role.
 *
 * @param deps - query dependencies
 * @param actor_id - the actor to check
 * @param role - the role to check for (e.g. `ROLE_ADMIN`)
 * @returns `true` if the actor and its account are active and the actor holds an active global `role` grant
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
 * Count **active** accounts (`deleted_at IS NULL`) holding an active global
 * role_grant for `role`, counting only grants on **active actors**
 * (`act.deleted_at IS NULL`) — and lock what it counted. Used by the last-admin
 * guards on `account_delete` / `account_purge` and on `role_grant_revoke` of an
 * `admin` grant: soft-delete revokes neither a tombstoned account's nor a
 * tombstoned actor's admin grant, so an unfiltered count would include unusable
 * admins — this joins `account` *and* filters the actor, so an account whose
 * only admin grant sits on a tombstoned actor no longer counts (otherwise the
 * guard could fail-open and let the last usable admin be removed).
 *
 * **Locks** every counted `role_grant`, `actor`, and `account` row
 * `FOR NO KEY UPDATE` until the caller's transaction ends. That conflicts with
 * another guard, so two guards racing to remove the last two admins serialize:
 * the second waits for the first to commit, re-reads the rows it changed, and
 * counts one. It conflicts with every write that lowers the count — a revoke's
 * or a soft delete's `UPDATE` of a counted row, a purge's `DELETE` — and with
 * the locks a credential mint, an offer, an invite and an offer accept (its
 * recipient's row and its grantor's, `query_account_lock_for_offer_accept`)
 * take on the account row. Run it inside the transaction that does the
 * removal.
 *
 * It does not conflict with a foreign key's `FOR KEY SHARE` — the lock an
 * insert or update naming a counted row takes (a new grant to a counted actor,
 * a cell's `created_by`). Such a write only adds a reference: it never
 * lowers the count, so the guard fails closed — what it counted is at most what
 * will stand, and a removal it allows leaves an admin. A purge that deletes a
 * row such a write names still takes `FOR UPDATE` and waits for it.
 *
 * Both removals, a purge and a delete, run this count when their target is an
 * admin, before any row of the target's (a purge after its advisory lock,
 * `query_account_purge_advisory_lock`), and again once they hold the target's
 * row (a purge's `query_account_lock_for_purge`, a delete's
 * `query_account_lock_live`): whether the target is an admin is read
 * unlocked, and an accept making it one can commit in between, with a revoke
 * it let pass ending every other admin. The second count re-locks only rows
 * the first holds, unless an admin was made in between — the target or
 * another — whose rows it then takes out of id order. A deadlock error then
 * rolls one of the two transactions back whole, removing nothing: the
 * removal, or the other — which may be a removal that would have committed,
 * and answers 503 (`database unavailable`). A purge's cascade writes no other
 * account's admin rows — the provenance stamps a grant names its granter by
 * carry no foreign key — so another guard meets it only at these counts.
 *
 * A revoke of a global `admin` grant runs it the same way twice: first
 * whatever the revokee's state, then under the revokee's account row
 * (`query_account_lock_for_revoke`) when the revokee reads as an active admin
 * there. A revokee tombstoned at the first count and undeleted before the row
 * lock is taken out of id order, as an admin made in between is above.
 * Twin of the Rust `query_count_active_accounts_with_global_role_locked`.
 *
 * The rows are locked in id order — account, then actor, then grant — as the
 * sort returns them: each account's row, its actors' and its grants' before
 * the next account's. `query_account_lock_live_parties` and
 * `query_account_lock_for_offer_accept` take account rows in the same order,
 * so an offer, an assign or an accept between two admins and an admin's
 * removal never wait on each other's rows in opposite orders. Ids never
 * change, so no concurrent update can move a row the sort has placed.
 *
 * `exclude_role_grant_id` leaves one grant out of the count, so a revoke asks
 * whether any active admin account would remain without that grant — an
 * account holding the grant on two actors keeps counting through the other.
 * The excluded grant is still locked, so two revokes of each other's grant
 * serialize rather than deadlock.
 *
 * @param deps - query dependencies
 * @param role - the role to count (e.g. `ROLE_ADMIN`)
 * @param exclude_role_grant_id - a grant to leave out of the count (the one being revoked)
 * @returns the number of distinct active accounts with an active global `role` grant
 * @mutates `role_grant` / `actor` / `account` rows - row-locks the counted rows for the transaction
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
 * Find the account ID of an account that holds an active **global** role_grant
 * for a given role.
 *
 * Global-only (`scope_id IS NULL`), like every builtin read: a scoped row of
 * the role confers nothing, so it must not resolve the keeper identity.
 *
 * Joins role_grant → actor → account, counting only an **active account + active
 * actor** (`deleted_at IS NULL` on both). This *resolves* an identity (the
 * daemon-token keeper via `resolve_keeper_account_id`), so a tombstoned actor
 * must not grant the role — the opposite posture from the removability guard
 * `query_account_has_global_role`, which stays unconditional. Returns the first
 * match by ascending `account.id` (deterministic under multiple holders), or
 * `null` if none.
 *
 * @param deps - query dependencies
 * @param role - the role to search for
 * @returns the account ID, or `null`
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

/** Result of `query_role_grant_revoke_for_scope` — every role_grant revoked plus every pending offer superseded by the scope-wide cascade. */
export interface RevokeForScopeResult {
	/**
	 * One entry per role_grant revoked by this call, in id order. Carries both the revokee's
	 * `actor_id` (the role_grant's grantee — drives `target_actor_id` audit
	 * envelopes) and `account_id` (the actor's account — drives
	 * `target_account_id` for SSE/WS socket-close fan-out). Empty array
	 * means no active role_grant was bound to the scope. `scope_kind` is
	 * surfaced for forensic completeness; the cascade itself keys on
	 * `scope_id` regardless of kind.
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
	 * Every pending offer at the scope — tuple-matched and orphan, undifferentiated
	 * — superseded in the same cascade. Each entry carries its grantor's
	 * `from_account_id`, as every supersede cascade's does; no
	 * `role_grant_offer_supersede` notification carries `scope_destroyed`, so a
	 * scope teardown tells no one.
	 *
	 * The caller is responsible for emitting `role_grant_offer_supersede` audit
	 * events with `reason: 'scope_destroyed'` and `cause_id: <destroyed scope row id>`
	 * per entry — the cause of every supersede here is the scope deletion,
	 * not any individual role_grant revoke (the revokes are themselves
	 * consequences of the scope going away).
	 */
	superseded_offers: Array<SupersededOffer>;
}

/**
 * Revoke every active role_grant bound to a scope and supersede every pending
 * offer at the scope, in one cascade.
 *
 * Use this from a consumer's parent-scope delete handler (e.g., classroom
 * deletion) — `role_grant.scope_id` and `role_grant_offer.scope_id` are polymorphic
 * with no FK constraint by design, so a parent row deletion would otherwise
 * orphan role_grants and offers. The cascade is **role-agnostic**: anything
 * attached to the destroyed scope is cleaned up.
 *
 * Its first statement takes the scope lock exclusive
 * (`query_scope_lock_exclusive`): every write that brings a grant or an offer
 * into the scope takes it shared (`query_scope_lock_shared` has the list), so
 * one in flight commits first and is ended here, and one after waits for this
 * transaction. A write whose consumer authorizer reads the scope reads it after
 * its lock, so once this teardown has removed the scope row and committed, the
 * write is refused. Call it before the transaction touches the scope row or
 * any other row a writer's authorizer locks — a teardown holding such a row
 * while it waits here on a writer that waits on that row deadlocks — or take
 * `query_scope_lock_exclusive` first.
 *
 * Then the updates run as separate statements, the scope's pending offers
 * locked in id order first, then the `role_grant` revoke (its rows locked in
 * id order, in the statement), then the supersede
 * of the offers that lock returned — offers before grants, as
 * `query_revoke_role_grant` takes them. The supersede writes only the rows it
 * locked; an offer written at the scope after that without the scope lock (a
 * raw insert, which no query here makes) is left pending rather than taken
 * out of order. The two halves are independent — orphan pending offers can
 * exist at a scope with no active role_grants, so the supersede half always
 * runs even when no role_grant was revoked.
 *
 * @param deps - query dependencies
 * @param scope_id - the scope whose role_grants and offers to terminate
 * @param revoked_by - the actor performing the cascade (audit trail)
 * @param reason - optional free-form reason, stamped on `role_grant.revoked_reason`.
 * @returns the revoked role_grants (with `account_id` for fan-out) and superseded offers (with `from_account_id` for fan-out)
 * @mutates `role_grant` table - sets `revoked_at`/`revoked_by`/`revoked_reason` on every active row at `scope_id`
 * @mutates `role_grant_offer` table - stamps `superseded_at` on every pending row at `scope_id` its lock took
 * @mutates the scope lock - holds `scope_id`'s advisory lock exclusive until the transaction ends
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
	// Revoke every active role_grant at the scope. CTE returns `actor_id` directly
	// from the role_grant row (drives `target_actor_id` audit envelopes); a join
	// against `actor` resolves `account_id` for `target_account_id`
	// + WS/SSE socket-close fan-out, all in one round-trip. The grants are
	// locked in id order (the subselect) whatever plan the UPDATE takes, and
	// returned in id order, so the teardown's audit rows come in one order on
	// both twins.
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
	// Supersede every pending offer at the scope — tuple-matched or orphan,
	// no distinction. The cause of every supersede in this cascade is the
	// scope deletion; offers tuple-matched to a revoked role_grant are not
	// tagged separately because the revoke is itself a consequence of the
	// scope going away.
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
