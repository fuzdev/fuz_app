/**
 * The cell rules in SQL: whether a caller may view a cell (`can_view_cell_sql`), and the
 * caller's level on it (`cell_access_sql`).
 *
 * `query_cell_list` and the relation lists apply the view rule before `LIMIT`, so
 * a hidden cell never takes a place in a page. A gate decides on the level, read by
 * `query_cell_for_caller` or `query_cell_access_for_caller` (`db/cell_queries.ts`).
 *
 * Each rule binds its caller through a `CellCaller`. A query that embeds a rule
 * also defines the `caller_role_grants` CTE (`caller_role_grants_cte`), which the
 * grant arms read.
 *
 * Twin of the Rust `fuz_cell::cell_access_sql`. Each fragment's text is held to
 * the Rust render through `src/test/db/cell_access_fragments.sql`, which the Rust
 * crate keeps a byte copy of.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import { has_scoped_role, type RequestContext } from '../auth/request_context.ts';
import { ROLE_ADMIN } from '../auth/role_schema.ts';

/**
 * A role grant a caller holds: the role and the scope it is held at (`null` for a
 * global grant).
 */
export interface CellCallerRoleGrant {
	readonly role: string;
	readonly scope_id: Uuid | null;
}

/**
 * The caller a cell rule binds:
 *
 * - `anonymous`: no acting actor. Only `public` cells admit it.
 * - `actor`: an acting actor with its active role grants.
 * - `unrestricted`: the server itself. The view rule admits it to every cell, and
 *   its level is `'manage'`.
 *
 * `cell_caller_from_auth` builds one from a request context.
 */
export type CellCaller =
	| { readonly kind: 'anonymous' }
	| {
			readonly kind: 'actor';
			readonly actor_id: Uuid;
			/** Whether the actor holds the global `admin` role, which admits every cell. */
			readonly is_admin: boolean;
			/** The actor's active role grants, which role-shaped cell grants are matched against. */
			readonly role_grants: ReadonlyArray<CellCallerRoleGrant>;
	  }
	| { readonly kind: 'unrestricted' };

export const CELL_CALLER_ANONYMOUS: Extract<CellCaller, { kind: 'anonymous' }> = {
	kind: 'anonymous'
};

/**
 * For a read made for the server itself, such as a seed. A request's read binds
 * its own caller (`cell_caller_from_auth`).
 */
export const CELL_CALLER_UNRESTRICTED: Extract<CellCaller, { kind: 'unrestricted' }> = {
	kind: 'unrestricted'
};

/**
 * The `CellCaller` for a request context. `null` and an account-only context, which
 * acts as no actor, are anonymous. It never gives the unrestricted caller.
 *
 * `is_admin` is the global `admin` grant, never a scoped one. The role grants are
 * the context's, filtered to active ones when it was loaded and not checked again here.
 * `confirm_role_grants_active` checks them again before a mutation commits.
 */
export const cell_caller_from_auth = (auth: RequestContext | null): CellCaller => {
	if (auth === null || auth.actor === null) return CELL_CALLER_ANONYMOUS;
	return {
		kind: 'actor',
		actor_id: auth.actor.id,
		is_admin: has_scoped_role(auth, ROLE_ADMIN, null),
		role_grants: auth.role_grants
	};
};

/** The `$N` placeholders where a query binds the caller (`cell_caller_params`). */
export interface CellCallerSqlParams {
	/** The global-admin flag (`bool`). */
	readonly is_admin: string;
	/** The acting actor (`uuid`), NULL when there is none. */
	readonly actor_id: string;
}

/**
 * The caller's four bind values, in the order `[is_admin, actor_id, roles, scope_ids]`.
 *
 * `roles` and `scope_ids` are parallel arrays, which `caller_role_grants_cte`
 * unnests. An unrestricted caller binds the admin flag and no actor.
 */
export const cell_caller_params = (
	caller: CellCaller
): [boolean, Uuid | null, Array<string>, Array<Uuid | null>] => {
	switch (caller.kind) {
		case 'anonymous':
			return [false, null, [], []];
		case 'unrestricted':
			return [true, null, [], []];
		case 'actor':
			return [
				caller.is_admin,
				caller.actor_id,
				caller.role_grants.map((g) => g.role),
				caller.role_grants.map((g) => g.scope_id)
			];
	}
};

/**
 * The `caller_role_grants` CTE, without its `WITH`: the caller's `(role, scope_id)`
 * pairs, which the grant arms of the cell rules read.
 *
 * @param roles - the placeholder of the roles array (`text[]`)
 * @param scope_ids - the placeholder of the scope ids (`uuid[]`), parallel to `roles`
 */
export const caller_role_grants_cte = (roles: string, scope_ids: string): string =>
	`caller_role_grants AS (
	   SELECT role, scope_id FROM unnest(${roles}::text[], ${scope_ids}::uuid[]) AS p(role, scope_id)
	 )`;

/**
 * Whether the `cell_grant` row `g_alias` names the caller. An actor-shaped grant
 * names its actor. A role-shaped grant names a caller holding its role at its
 * scope, or at any scope when its `scope_id` is NULL.
 *
 * Needs `caller_role_grants_cte` in the query.
 *
 * @param actor_id - the placeholder of the caller's actor (`uuid`)
 */
export const cell_grant_admits_caller_sql = (g_alias: string, actor_id: string): string => `(
	     (${actor_id}::uuid IS NOT NULL AND ${g_alias}.actor_id = ${actor_id})
	     OR (
	       ${g_alias}.role IS NOT NULL
	       AND EXISTS (
	         SELECT 1 FROM caller_role_grants p
	         WHERE p.role = ${g_alias}.role
	           AND (${g_alias}.scope_id IS NULL OR p.scope_id IS NOT DISTINCT FROM ${g_alias}.scope_id)
	       )
	     )
	   )`;

/**
 * The view rule over the cell `c_alias`: it admits an admin, the owner, everyone
 * on a `public` cell, and an actor a `cell_grant` of any level names.
 *
 * Needs `caller_role_grants_cte` in the query. It doesn't check `deleted_at`: the query does.
 */
export const can_view_cell_sql = (c_alias: string, params: CellCallerSqlParams): string => {
	const { is_admin, actor_id } = params;
	return `(
	     ${is_admin}::bool
	     OR (${actor_id}::uuid IS NOT NULL AND ${c_alias}.created_by = ${actor_id})
	     OR ${c_alias}.visibility = 'public'
	     OR (${actor_id}::uuid IS NOT NULL AND EXISTS (
	       SELECT 1 FROM cell_grant g
	       WHERE g.cell_id = ${c_alias}.id AND ${cell_grant_admits_caller_sql('g', actor_id)}
	     ))
	   )`;
};

/**
 * A caller's level on a cell, each including the ones after it: `'manage'`
 * (the cell's deletion, visibility and grants), `'edit'` (its content, fields
 * and members), `'view'`, or `'none'`. The cell's audit timeline is no level's:
 * only a global `admin` reads it (`cell_audit_list`).
 */
export type CellAccess = 'none' | 'view' | 'edit' | 'manage';

/** Whether a level lets the caller edit the cell: `'edit'` or `'manage'`. */
export const cell_access_edits = (access: CellAccess): boolean =>
	access === 'edit' || access === 'manage';

/**
 * The caller's `CellAccess` on the cell `c_alias`, as a SQL `text` expression. The
 * first that holds:
 *
 * - `'manage'`: an admin, the owner (`created_by`), or an unrestricted caller.
 * - `'edit'`: an `editor` grant names the caller, and the cell has an owner. On a
 *   cell with a NULL `created_by` that grant gives only `'view'`.
 * - `'view'`: `can_view_cell_sql` admits the caller.
 * - `'none'`.
 *
 * Needs `caller_role_grants_cte` in the query. It doesn't check `deleted_at`: the query does.
 */
export const cell_access_sql = (c_alias: string, params: CellCallerSqlParams): string => {
	const { is_admin, actor_id } = params;
	return `(CASE
	     WHEN ${is_admin}::bool THEN 'manage'
	     WHEN ${actor_id}::uuid IS NOT NULL AND ${c_alias}.created_by = ${actor_id} THEN 'manage'
	     WHEN ${c_alias}.created_by IS NOT NULL
	       AND EXISTS (
	         SELECT 1 FROM cell_grant e
	         WHERE e.cell_id = ${c_alias}.id AND e.level = 'editor'
	           AND ${cell_grant_admits_caller_sql('e', actor_id)}
	       ) THEN 'edit'
	     WHEN ${can_view_cell_sql(c_alias, params)} THEN 'view'
	     ELSE 'none'
	   END)`;
};

/**
 * The `shared_with: 'me'` rule over the cell `c_alias`: a cell the caller doesn't
 * own that a `cell_grant` of any level names them on. A cell with no owner counts.
 * Being an admin, or the cell being `public`, admits nothing here.
 *
 * Needs `caller_role_grants_cte` in the query. It doesn't check `deleted_at`: the query does.
 *
 * Keep the grant check one `EXISTS`, which the planner can turn into a semi-join. It
 * can't for an `IN` under an `OR`.
 *
 * @param actor_id - the placeholder of the caller's actor (`uuid`)
 */
export const cell_shared_with_caller_sql = (c_alias: string, actor_id: string): string => `(
	     ${actor_id}::uuid IS NOT NULL
	     AND ${c_alias}.created_by IS DISTINCT FROM ${actor_id}
	     AND EXISTS (
	       SELECT 1 FROM cell_grant g
	       WHERE g.cell_id = ${c_alias}.id
	         AND ${cell_grant_admits_caller_sql('g', actor_id)}
	     )
	   )`;
