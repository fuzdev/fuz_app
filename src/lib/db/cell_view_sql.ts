/**
 * `can_view_cell` in SQL — the view predicate a query applies to a cell row
 * before `LIMIT`, so a page holds only rows the caller may view.
 *
 * `can_view_cell_sql` is the one SQL form of the predicate: `query_cell_list`
 * embeds it (adding the steward arm beside it), and the relation lists apply
 * it to the cell at the other end of each edge. It binds the caller through a
 * `CellViewer` (`auth/cell_authorize.ts`'s `cell_viewer_from_auth` builds one
 * from a request context), and the role-shaped grant arm reads the
 * `caller_role_grants` CTE `caller_role_grants_cte` defines. Twin of the Rust
 * `fuz_cell::cell_view_sql`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import { cell_review_admits_audience_sql, cell_review_admits_editor_sql } from './cell_review.ts';

/**
 * One of a viewer's active role grants, as the view predicate reads it: the
 * role and the scope it is held at (`null` = a global grant).
 */
export interface CellViewerRoleGrant {
	readonly role: string;
	readonly scope_id: Uuid | null;
}

/**
 * The caller a view predicate binds — what `can_view_cell` reads off the
 * request context, as one of three arms on `kind`:
 *
 * - `anonymous` — no acting actor: admitted by the public arm alone. An
 *   account-grain caller is anonymous here too, since it acts as no actor
 *   and holds no role grants (`cell_viewer_from_auth`).
 * - `actor` — an acting actor with its active role grants. Role grants need
 *   an acting actor, so only this arm carries any.
 * - `unrestricted` — a server-side read that filters nothing
 *   (`CELL_VIEWER_UNRESTRICTED`), spelled out rather than posing as an admin.
 */
export type CellViewer =
	| { readonly kind: 'anonymous' }
	| {
			readonly kind: 'actor';
			/** The acting actor — the owner arm and the actor-shaped grant arm. */
			readonly actor_id: Uuid;
			/** Whether the actor holds the global admin role — the arm that admits every cell. */
			readonly is_admin: boolean;
			/** The actor's active role grants — the role-shaped grant arm and the steward arms. */
			readonly role_grants: ReadonlyArray<CellViewerRoleGrant>;
	  }
	| { readonly kind: 'unrestricted' };

/** An anonymous caller — admitted by the public arm alone. */
export const CELL_VIEWER_ANONYMOUS: CellViewer = { kind: 'anonymous' };

/**
 * A server-side read that filters nothing. For a caller that applies its own
 * view check afterwards (the `cell_get` bundle) or acts for the server itself.
 */
export const CELL_VIEWER_UNRESTRICTED: CellViewer = { kind: 'unrestricted' };

/** Where a query binds the `CellViewer` facts `can_view_cell_sql` reads — each a `$N` placeholder. */
export interface CellViewerSqlParams {
	/** The global-admin flag (`bool`). */
	readonly is_admin: string;
	/** The acting actor (`uuid`, NULL when anonymous) — the owner arm and the actor-shaped grant arm. */
	readonly actor_id: string;
}

/**
 * The viewer's bind values, in the order `[is_admin, actor_id, roles,
 * scope_ids]` — the arm unzipped into the four parameters the SQL reads.
 *
 * The role grants travel as pairs and are unzipped here into the parallel
 * arrays `caller_role_grants_cte` unnests, so the arrays are parallel by
 * construction. `unrestricted` binds the admin flag with no actor, the one
 * arm of `can_view_cell_sql` that admits every cell; `anonymous` binds no
 * actor, no admin flag and no role grants.
 *
 * @param viewer - the caller
 * @returns the four bind values
 */
export const cell_viewer_params = (
	viewer: CellViewer
): [boolean, Uuid | null, Array<string>, Array<Uuid | null>] => {
	switch (viewer.kind) {
		case 'anonymous':
			return [false, null, [], []];
		case 'unrestricted':
			return [true, null, [], []];
		case 'actor':
			return [
				viewer.is_admin,
				viewer.actor_id,
				viewer.role_grants.map((g) => g.role),
				viewer.role_grants.map((g) => g.scope_id)
			];
	}
};

/**
 * The `caller_role_grants` CTE body (no `WITH`): the caller's
 * `(role, scope_id)` pairs, unnested once per query from the parallel arrays
 * `cell_viewer_params` binds at placeholders `roles` and `scope_ids`, so the grant arms and the steward
 * arm's moderator check read one set of pairs rather than each re-scanning
 * `unnest`.
 *
 * @param roles - the placeholder of the roles array (`text[]`)
 * @param scope_ids - the placeholder of the scope-id array (`uuid[]`)
 * @returns the CTE body
 */
export const caller_role_grants_cte = (roles: string, scope_ids: string): string =>
	`caller_role_grants AS (
	   SELECT role, scope_id FROM unnest(${roles}::text[], ${scope_ids}::uuid[]) AS p(role, scope_id)
	 )`;

/**
 * The `cell_grant` admits-caller predicate over grant alias `g_alias`: an
 * actor-shaped grant matches the actor at placeholder `actor_id`; a
 * role-shaped grant matches a `(role, scope_id)` pair in the
 * `caller_role_grants` CTE (a NULL grant `scope_id` matches any scope).
 * Mirrors `grant_admits` in `auth/cell_authorize.ts`.
 *
 * @param g_alias - the `cell_grant` alias in the enclosing query
 * @param actor_id - the placeholder of the caller's actor (`uuid`)
 * @returns the SQL predicate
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
 * `can_view_cell` over the cell alias `c_alias`: admin, the owner, or — while
 * the cell's `review_state` admits an audience — `public` or a `cell_grant` of
 * any level admitting the caller, or — while it admits an editor (a pending
 * contribution too) — an `editor` grant admitting the caller.
 *
 * Reads the caller at `params`; the grant arms need the
 * `caller_role_grants_cte` in scope. Liveness (`deleted_at IS NULL`) is the
 * query's own clause, as `can_view_cell` reads a loaded live row.
 *
 * @param c_alias - the `cell` alias in the enclosing query
 * @param params - where the query binds the caller
 * @returns the SQL predicate (parenthesized)
 */
export const can_view_cell_sql = (c_alias: string, params: CellViewerSqlParams): string => {
	const { is_admin, actor_id } = params;
	return `(
	     ${is_admin}::bool
	     OR (${actor_id}::uuid IS NOT NULL AND ${c_alias}.created_by = ${actor_id})
	     OR (${cell_review_admits_audience_sql(c_alias)} AND (
	       ${c_alias}.visibility = 'public'
	       OR (${actor_id}::uuid IS NOT NULL AND EXISTS (
	         SELECT 1 FROM cell_grant g
	         WHERE g.cell_id = ${c_alias}.id AND ${cell_grant_admits_caller_sql('g', actor_id)}
	       ))
	     ))
	     OR (${cell_review_admits_editor_sql(c_alias)} AND ${actor_id}::uuid IS NOT NULL AND EXISTS (
	       SELECT 1 FROM cell_grant g
	       WHERE g.cell_id = ${c_alias}.id AND g.level = 'editor'
	         AND ${cell_grant_admits_caller_sql('g', actor_id)}
	     ))
	   )`;
};
