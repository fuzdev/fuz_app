/**
 * The cell rules in SQL: the view predicate a query applies to a cell row
 * before `LIMIT`, so a page holds only rows the caller may view, the caller's
 * level on a cell, who reviews a root, and the steward arm.
 *
 * `can_view_cell_sql` is the one SQL form of the view rule: `query_cell_list`
 * embeds it (adding the steward arm, `cell_steward_sql`, beside it), and the
 * relation lists apply it to the cell at the other end of each edge.
 * `cell_access_sql` answers the caller's `CellAccess` on a cell, its view arm
 * that same predicate, and `root_reviewer_sql` who reviews a root, which the
 * steward arm embeds. `cell_shared_with_caller_sql` is
 * the `shared_with: 'me'` list's rule, the caller's grant footprint.
 * `query_cell_for_viewer` (`db/cell_queries.ts`) is the one read every cell
 * gate decides on: a cell with the caller's level on it, and with
 * `query_cell_for_viewer_with_review` its review and steward arm too. Each
 * binds the caller through a `CellViewer`, which `cell_viewer_from_auth`
 * builds from a request context, and the role-shaped arms read the
 * `caller_role_grants` CTE `caller_role_grants_cte` defines. Twin of the
 * Rust `fuz_cell::cell_access_sql`: each fragment's text is held to the Rust
 * render through the rendered file `src/test/db/cell_access_fragments.sql`,
 * which the Rust crate keeps a byte copy of.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import {
	cell_review_admits_audience_sql,
	cell_review_admits_editor_sql,
	cell_review_is_stewardable_sql
} from './cell_review.ts';
import { has_scoped_role, type RequestContext } from '../auth/request_context.ts';
import { ROLE_ADMIN } from '../auth/role_schema.ts';

/**
 * One of a viewer's active role grants, as the view predicate reads it: the
 * role and the scope it is held at (`null` = a global grant).
 */
export interface CellViewerRoleGrant {
	readonly role: string;
	readonly scope_id: Uuid | null;
}

/**
 * The caller a cell rule binds — what the rules read off the request context,
 * as one of three arms on `kind`:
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
export const CELL_VIEWER_ANONYMOUS: Extract<CellViewer, { kind: 'anonymous' }> = {
	kind: 'anonymous'
};

/**
 * A server-side read that filters nothing. For a caller that applies its own
 * view check afterwards (the `cell_get` bundle) or acts for the server itself.
 */
export const CELL_VIEWER_UNRESTRICTED: CellViewer = { kind: 'unrestricted' };

/**
 * The `CellViewer` the SQL cell rules bind for `auth`: the acting actor, the
 * global `admin` grant, and the role grants a role-shaped cell grant is
 * matched against — the context's, active-filtered at load
 * (`query_role_grant_find_active_for_actor`), so expiry is not judged again; a
 * mutation's pre-commit reconfirm (`confirm_role_grants_active`) refuses one
 * revoked before its commit or expired before its transaction began.
 *
 * The admin bypass is the **global** `admin` grant
 * (`has_scoped_role(auth, ROLE_ADMIN, null)`), never a scoped one. An
 * account-grain context binds as anonymous: it acts as no actor and holds no
 * role grants, so for cells it is admitted exactly as anonymous is. Never the
 * unrestricted viewer.
 *
 * @param auth - request context, or `null` for unauthenticated callers
 * @returns the viewer
 */
export const cell_viewer_from_auth = (auth: RequestContext | null): CellViewer => {
	if (auth === null || auth.actor === null) return CELL_VIEWER_ANONYMOUS;
	return {
		kind: 'actor',
		actor_id: auth.actor.id,
		is_admin: has_scoped_role(auth, ROLE_ADMIN, null),
		role_grants: auth.role_grants
	};
};

/**
 * Where a query binds the `CellViewer` facts the fragments read
 * (`can_view_cell_sql`, `cell_access_sql`, `root_reviewer_sql`,
 * `cell_steward_sql`) — each a `$N`
 * placeholder.
 */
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
 * The view rule over the cell alias `c_alias`: admin, the owner, or — while
 * the cell's `review_state` admits an audience — `public` or a `cell_grant` of
 * any level admitting the caller, or — while it admits an editor (a pending
 * contribution too) — an `editor` grant admitting the caller.
 *
 * Reads the caller at `params`; the grant arms need the
 * `caller_role_grants_cte` in scope. Liveness (`deleted_at IS NULL`) is the
 * query's own clause.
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

/**
 * A caller's level on a cell, each including the ones before it: `'manage'`
 * (the cell's deletion, visibility, grants and audit timeline), `'edit'` (its
 * content, fields and items), `'view'`, or `'none'`.
 */
export type CellAccess = 'none' | 'view' | 'edit' | 'manage';

/**
 * The caller's `CellAccess` on the cell alias `c_alias`, as a SQL text
 * expression, highest arm first:
 *
 * - `'manage'` — the global admin flag, or the owner (`created_by` is the
 *   acting actor). A system cell (`created_by` NULL) has no owner.
 * - `'edit'` — the cell is owned, its `review_state` admits an editor
 *   (`cell_review_admits_editor_sql`), and an `editor` grant admits the caller.
 * - `'view'` — `can_view_cell_sql` itself, so the level and the list filter
 *   can't disagree.
 * - `'none'` otherwise.
 *
 * An unrestricted viewer (`CELL_VIEWER_UNRESTRICTED`) reads as `'manage'`. Needs
 * the `caller_role_grants_cte` in scope; liveness is the query's own clause.
 *
 * @param c_alias - the `cell` alias in the enclosing query
 * @param params - where the query binds the caller
 * @returns the SQL expression (parenthesized), of type `text`
 */
export const cell_access_sql = (c_alias: string, params: CellViewerSqlParams): string => {
	const { is_admin, actor_id } = params;
	return `(CASE
	     WHEN ${is_admin}::bool THEN 'manage'
	     WHEN ${actor_id}::uuid IS NOT NULL AND ${c_alias}.created_by = ${actor_id} THEN 'manage'
	     WHEN ${c_alias}.created_by IS NOT NULL
	       AND ${cell_review_admits_editor_sql(c_alias)}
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
 * How a caller reviews the contributions under a root — what `root_reviewer_sql`
 * answers. A `'manager'` manages the root (a global admin or its owner); a
 * `'moderator'` holds review authority alone, never the manage tier. Twin of
 * the Rust `fuz_cell::cell_access_sql::RootReviewer`.
 */
export type RootReviewer = 'manager' | 'moderator';

/**
 * Who reviews the contributions under the root alias `r_alias`, as a SQL text
 * expression: NULL on a deleted root, which has no reviewers; on a live one
 * `'manager'` for the global admin flag or the root's owner, `'moderator'`
 * while the caller holds a role of `moderator_roles` scoped to the root's id
 * (read from `caller_role_grants`; a global grant of the role reviews no
 * root), else NULL. An unrestricted viewer (`CELL_VIEWER_UNRESTRICTED`) reads
 * as `'manager'` on a live root.
 *
 * Needs the `caller_role_grants_cte` in scope.
 *
 * @param r_alias - the root's `cell` alias in the enclosing query
 * @param params - where the query binds the caller
 * @param moderator_roles - the placeholder of `RoleRegistry.moderator_roles` (`text[]`)
 * @returns the SQL expression (parenthesized), of type `text`
 */
export const root_reviewer_sql = (
	r_alias: string,
	params: CellViewerSqlParams,
	moderator_roles: string
): string => {
	const { is_admin, actor_id } = params;
	return `(CASE
	     WHEN ${r_alias}.deleted_at IS NOT NULL THEN NULL
	     WHEN ${is_admin}::bool OR (${actor_id}::uuid IS NOT NULL AND ${r_alias}.created_by = ${actor_id}) THEN 'manager'
	     WHEN EXISTS (
	       SELECT 1 FROM caller_role_grants m
	       WHERE m.role = ANY(${moderator_roles}::text[]) AND m.scope_id = ${r_alias}.id
	     ) THEN 'moderator'
	   END)`;
};

/**
 * The steward arm over the cell alias `c_alias`: the caller reviews the live
 * governing root (`root_reviewer_sql`, with the moderator roles at
 * `moderator_roles`) of a pending or rejected contribution. Never part of the
 * level, since a steward may lack view: `query_cell_list` ORs it beside the
 * view predicate and `query_cell_for_viewer_with_review` answers it beside the
 * level, one text for both, so the list and the gates can't disagree on it.
 * Needs the `caller_role_grants_cte` in scope.
 *
 * **Where it applies** — the reads a reviewer works from: `cell_get`, the
 * cell-scoped fact route, and `cell_list`'s general predicate
 * (`query_cell_list`); a site consults it only once the level is `'none'`.
 *
 * **Where it must not** — every other read keeps the view rule alone:
 * `cell_clone` (a steward copying a contribution out from under its
 * review), the parent check on `cell_create` (a steward contributing under
 * a pending post), the relation endpoint gates, `query_cell_visible_ids`
 * (the `cell_get` bundle), the field / item lists' SQL view filter and
 * `cell_item_move`'s slot filter, `cell_list`'s `shared_with` semi-join (a
 * grant footprint, not a review queue), `cell_grant_revoke`'s
 * `still_admitted` recompute, and the cell gates
 * (`auth/cell_action_helpers.ts`). Widening one of these is a decision, not a
 * sweep. Twin of the Rust `fuz_cell::cell_access_sql::cell_steward_sql`.
 *
 * @param c_alias - the `cell` alias in the enclosing query
 * @param params - where the query binds the caller
 * @param moderator_roles - the placeholder of `RoleRegistry.moderator_roles` (`text[]`)
 * @returns the SQL predicate (parenthesized)
 */
export const cell_steward_sql = (
	c_alias: string,
	params: CellViewerSqlParams,
	moderator_roles: string
): string =>
	`(${params.actor_id}::uuid IS NOT NULL AND ${c_alias}.root_id IS NOT NULL AND ${cell_review_is_stewardable_sql(c_alias)}
	       AND EXISTS (
	         SELECT 1 FROM cell r
	         WHERE r.id = ${c_alias}.root_id
	           AND ${root_reviewer_sql('r', params, moderator_roles)} IS NOT NULL
	       ))`;

/**
 * The `shared_with: 'me'` rule over the cell alias `c_alias`: a cell another
 * actor owns that a `cell_grant` admits the caller at placeholder `actor_id`
 * to — a grant of any level while the cell's `review_state` admits an
 * audience, an `editor` grant while it admits an editor (a pending
 * contribution too), as in `can_view_cell_sql`. The caller's grant
 * footprint, so no admin bypass, no public arm and no steward arm.
 *
 * One `EXISTS` with the review rule read off the grant that admits: the
 * planner pulls it up to a semi-join on every supported Postgres, where an
 * `IN` per review arm under an `OR` stays a hashed subplan and falls to a
 * per-row scan once the grant set outgrows hash memory. Every plan still
 * scans `cell`; no form starts from the caller's grants, since the role arm
 * of `cell_grant_admits_caller_sql` reads every role-shaped grant.
 *
 * The caller is never the owner. `IS DISTINCT FROM`, not `<>`, so a system
 * cell (NULL `created_by`) a grant admits the caller to still lists. Needs
 * the `caller_role_grants_cte` in scope; liveness is the query's own clause.
 *
 * @param c_alias - the `cell` alias in the enclosing query
 * @param actor_id - the placeholder of the caller's actor (`uuid`)
 * @returns the SQL predicate (parenthesized)
 */
export const cell_shared_with_caller_sql = (c_alias: string, actor_id: string): string => `(
	     ${actor_id}::uuid IS NOT NULL
	     AND ${c_alias}.created_by IS DISTINCT FROM ${actor_id}
	     AND EXISTS (
	       SELECT 1 FROM cell_grant g
	       WHERE g.cell_id = ${c_alias}.id
	         AND ${cell_grant_admits_caller_sql('g', actor_id)}
	         AND (${cell_review_admits_audience_sql(c_alias)}
	           OR (g.level = 'editor' AND ${cell_review_admits_editor_sql(c_alias)}))
	     )
	   )`;
