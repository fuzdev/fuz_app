/**
 * Cell view + edit + manage authorization helpers.
 *
 * Pure functions over `(auth, cell, grants)`. No DB I/O; the caller is
 * responsible for loading the cell row and the cell's grant list out-of-
 * band, then handing both to the predicate.
 *
 * Unauthenticated callers pass `null` for `auth` — public pages can
 * resolve `cell.visibility === 'public'` cells without a session, and
 * that branch is the only path that admits them. Callers may pass `null`
 * for `grants` in that case (and any case where they know they don't
 * need to consider grants); `grant_admits` short-circuits on null.
 *
 * Three tiers:
 *
 * - `can_view_cell` — admin / owner / public / any `viewer`+ grant, the
 *   public and grant arms only while the cell's `review_state` admits an
 *   audience (`db/cell_review.ts`: unreviewed or `'admitted'`) — except
 *   an `editor` grant, which also reads a `'pending'` contribution.
 * - `can_edit_cell` — admin / owner / `editor` grant, the grant arm only
 *   while the cell's `review_state` admits an editor (unreviewed, `'admitted'`
 *   or `'pending'`). NULL `created_by` is admin-only (system-origin
 *   defense-in-depth).
 * - `can_manage_cell` — admin / owner only. Not delegable, not a grant
 *   level. Gates the manage tier: `cell_delete`, `visibility` writes, and all
 *   grant management (`cell_grant_create` / `_list` / `_revoke`).
 * - `root_reviewer` — whether `auth` reviews the contributions under a
 *   root: `'manager'` (`can_manage_cell` on the root) or `'moderator'` (an
 *   active grant of a `scope_authority: 'moderator'` role scoped to the live
 *   root). A moderator reviews but never manages.
 * - `can_steward_cell` — a reviewer of the governing root (`root_reviewer`)
 *   reading a pending or rejected contribution under it. A separate read arm
 *   beside `can_view_cell`, composed only at the surfaces a reviewer works
 *   from (`auth/cell_steward.ts` names them).
 *
 * Grant-admit branches: per-`actor_id` grants admit the matching
 * actor; `(role, scope_id?)` grants admit any holder of an active
 * role_grant matching those literals (`scope_id IS NULL` admits any-scope
 * role_grant). The grant's `level` (`viewer` / `editor`) gates which
 * predicate it satisfies.
 *
 * The admin bypass on every tier is the **global** `admin` grant
 * (`has_scoped_role(auth, ROLE_ADMIN, null)`), never a scoped one.
 *
 * Review gates the audience: a cell's effective audience is its
 * visibility or grants **and** its admission, so a pending or rejected
 * contribution is readable through `can_view_cell` by its owner, a global
 * admin, and — while pending — an `editor` grant's holder, whatever its
 * `visibility` or viewer grants say. An editor who may edit a pending
 * contribution may read it too; a rejected one is no editor's. The owner,
 * admin, and manage arms don't consult the marker.
 *
 * @module
 */

import { has_any_scoped_role, has_scoped_role, type RequestContext } from './request_context.ts';
import { ROLE_ADMIN, type RoleRegistry } from './role_schema.ts';

import type { CellRow, CellViewRow } from '../db/cell_queries.ts';
import { CELL_VIEWER_ANONYMOUS, type CellViewer } from '../db/cell_access_sql.ts';
import type { CellGrantRow } from '../db/cell_grant_queries.ts';
import {
	cell_review_admits_audience,
	cell_review_admits_editor,
	cell_review_is_stewardable
} from '../db/cell_review.ts';

/**
 * Whether any grant admits `auth` at the given level.
 *
 * `null` grants short-circuits to false — callers who skipped the load
 * (e.g. unauthenticated requests, where no grant could admit anyway)
 * pass null instead of allocating an empty array. Authenticated
 * callers that loaded a list pass it as-is; an empty array is
 * semantically distinct ("loaded, no grants exist") and walks to false
 * via the empty `for...of`.
 *
 * Actor-shaped grants match `auth.actor.id`. Role-shaped grants walk
 * `auth.role_grants` for an active role_grant with matching role and either a
 * matching `scope_id` or `g.scope_id IS NULL` (any scope). The request
 * context's grants were active-filtered at load
 * (`query_role_grant_find_active_for_actor`), so expiry is not judged again
 * here; a mutation's pre-commit reconfirm (`confirm_role_grants_active`)
 * refuses one whose grant was revoked before its commit or expired before its
 * transaction began. Twin of the Rust
 * `grant_admits`.
 */
const grant_admits = (
	auth: RequestContext,
	grants: ReadonlyArray<CellGrantRow> | null,
	required_level: 'viewer' | 'editor'
): boolean => {
	if (grants === null) return false;
	for (const g of grants) {
		// Editor-required filters out viewer-level grants up front.
		if (required_level === 'editor' && g.level !== 'editor') continue;
		if (g.actor_id !== null) {
			// Actor-shaped grants only match a resolved acting actor. Account-
			// grain auth (no `acting` declared on input → `actor: null`) cannot
			// match an actor-id grant by definition.
			if (auth.actor !== null && g.actor_id === auth.actor.id) return true;
			continue;
		}
		// Role-shaped principal. The CHECK constraint on cell_grant
		// guarantees `role IS NOT NULL` here (actor_id xor role).
		const matched = auth.role_grants.some(
			(p) => p.role === g.role && (g.scope_id === null || p.scope_id === g.scope_id)
		);
		if (matched) return true;
	}
	return false;
};

/**
 * Whether `auth` owns `cell` (the implicit manage tier below admin).
 *
 * Owner is the `cell.created_by` actor field — not a role, not a
 * delegable grant level. NULL `created_by` (system origin) is never
 * owned by anyone; the explicit `created_by !== null` guard keeps that
 * a load-bearing property rather than relying on JS equality returning
 * false for NULL.
 */
const is_owner = (auth: RequestContext, cell: Pick<CellRow, 'created_by'>): boolean =>
	auth.actor !== null && cell.created_by !== null && cell.created_by === auth.actor.id;

/**
 * View authorization for a cell.
 *
 * - Admin: always allowed.
 * - Owner (`cell.created_by === auth.actor.id`): allowed.
 * - `cell.visibility === 'public'`: allowed for everyone, including
 *   unauthenticated callers (e.g. a public landing cell) — while the cell's
 *   `review_state` admits an audience (`cell_review_admits_audience`).
 * - Any active grant on the cell admits the caller (actor-shaped:
 *   match on actor_id; role-shaped: match on `(role, scope_id?)`
 *   against an active role_grant) — under the same review admission.
 * - An active `editor` grant admits the caller while the cell's `review_state`
 *   admits an editor (`cell_review_admits_editor`) — a pending
 *   contribution too, so the editor reads what they may edit.
 * - Otherwise: false.
 *
 * A pending contribution stays with its owner, admins and editors, and a
 * rejected one with its owner and admins, even when public or granted.
 *
 * Reads only the view facts (`visibility`, `review_state`, `created_by`), so a
 * full `CellRow` and the narrow `CellViewRow` both answer it.
 *
 * @param auth - request context, or `null` for unauthenticated callers
 * @param cell - the cell row, or its view facts
 * @param grants - the cell's grant list, or `null` to skip the grant branch
 * @returns whether the caller may view the cell
 */
export const can_view_cell = (
	auth: RequestContext | null,
	cell: Omit<CellViewRow, 'id'>,
	grants: ReadonlyArray<CellGrantRow> | null
): boolean => {
	if (auth && has_scoped_role(auth, ROLE_ADMIN, null)) return true;
	if (auth && is_owner(auth, cell)) return true;
	if (cell_review_admits_audience(cell.review_state)) {
		if (cell.visibility === 'public') return true;
		if (auth && grant_admits(auth, grants, 'viewer')) return true;
		return false;
	}
	// a pending contribution is still its editors' to read
	if (cell_review_admits_editor(cell.review_state)) {
		return auth !== null && grant_admits(auth, grants, 'editor');
	}
	return false;
};

/**
 * The `CellViewer` a SQL view filter (`db/cell_access_sql.ts`) binds for
 * `auth` — the facts `can_view_cell` reads, so the two admit the same cells:
 * the acting actor, the global `admin` grant, and the role grants
 * `grant_admits` matches against — the context's, active-filtered at load.
 *
 * An account-grain context binds as anonymous: it acts as no actor and holds
 * no role grants, so for cells it is admitted exactly as anonymous is.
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
 * Edit authorization for a cell.
 *
 * Unauthenticated callers can never edit. Admin always allowed.
 *
 * IMPORTANT: the `cell.created_by === null` branch is **explicit
 * defense-in-depth**. NULL `created_by` means system origin (well-known
 * cells seeded by migration, future daemon/agent cells). Non-admin edits
 * MUST be denied — editor-level grants do NOT bypass this guard,
 * because system cells are policy-controlled at admin level. Do NOT
 * collapse into a single equality check that would silently return
 * `false` for NULL via JS equality semantics — the explicit branch
 * survives refactors and reads as a load-bearing security property.
 *
 * The `editor` grant arm requires the cell's `review_state` to admit an editor
 * (`cell_review_admits_editor`: unreviewed, `'admitted'` or
 * `'pending'`): an edit that sends an admitted contribution back to review
 * leaves its editors editing, and `can_view_cell` reads it to them too; a
 * grant stops admitting once the contribution is rejected, for writes as for
 * reads (every write verb echoes or reveals the row it touched).
 *
 * @param auth - request context, or `null` for unauthenticated callers
 * @param cell - the cell row
 * @param grants - the cell's grant list, or `null` to skip the grant branch
 * @returns whether the caller may edit the cell
 */
export const can_edit_cell = (
	auth: RequestContext | null,
	cell: CellRow,
	grants: ReadonlyArray<CellGrantRow> | null
): boolean => {
	if (!auth) return false;
	if (has_scoped_role(auth, ROLE_ADMIN, null)) return true;
	if (cell.created_by === null) return false; // explicit: NULL = admin-only
	// Owner check requires a resolved acting actor — account-grain auth
	// (`actor: null`) cannot match an actor-id `created_by`. Grant-admit
	// fallback below handles the actor-grain editor-grant path.
	if (is_owner(auth, cell)) return true;
	// the grant arm follows editor admission, as `can_view_cell`'s editor arm
	if (!cell_review_admits_editor(cell.review_state)) return false;
	if (grant_admits(auth, grants, 'editor')) return true;
	return false;
};

/**
 * Manage authorization for a cell — `admin || owner`.
 *
 * The implicit tier above editor: gates `cell_delete`, `visibility` writes,
 * and all grant management (`cell_grant_create` / `_list` / `_revoke`). NOT
 * delegable and NOT a grant level — an editor-grant holder is never a
 * manager. Grants are not consulted.
 *
 * NULL `created_by` (system origin) has no owner, so manage falls to
 * admin only — the explicit NULL guard lives in `is_owner`.
 *
 * @param auth - request context, or `null` for unauthenticated callers
 * @param cell - the cell row
 * @returns whether the caller is in the manage tier for the cell
 */
export const can_manage_cell = (auth: RequestContext | null, cell: CellRow): boolean => {
	if (!auth) return false;
	if (has_scoped_role(auth, ROLE_ADMIN, null)) return true;
	return is_owner(auth, cell);
};

/**
 * How a caller reviews the contributions under a root — what `root_reviewer`
 * answers. A `'manager'` manages the root (`can_manage_cell`); a
 * `'moderator'` holds review authority alone, never the manage tier.
 * Twin of the Rust `fuz_cell::cell_authz::RootReviewer`.
 */
export type RootReviewer = 'manager' | 'moderator';

/**
 * Whether, and how, `auth` reviews the contributions under `root`.
 *
 * - `'manager'` when `can_manage_cell` admits `auth` on `root` (a global
 *   admin or the root's owner).
 * - `'moderator'` when `root` is live and `auth` holds an active grant of a
 *   `roles.moderator_roles` role scoped to `root.id`. Only a scoped grant
 *   counts: a global grant row of a moderator role (which the grant verbs
 *   refuse, but a lower writer may leave) confers authority over no root. The
 *   arm doesn't go through the owner check, so a root with a NULL
 *   `created_by` is moderatable.
 * - `null` otherwise, unauthenticated callers included.
 *
 * Twin of the Rust `fuz_cell::cell_authz::root_reviewer`.
 *
 * @param auth - request context, or `null` for unauthenticated callers
 * @param root - the governing root
 * @param roles - the role registry, for its `moderator_roles`
 * @returns the caller's review authority under `root`, or `null`
 */
export const root_reviewer = (
	auth: RequestContext | null,
	root: CellRow,
	roles: RoleRegistry
): RootReviewer | null => {
	if (auth === null) return null;
	if (can_manage_cell(auth, root)) return 'manager';
	if (root.deleted_at === null && has_any_scoped_role(auth, roles.moderator_roles, root.id)) {
		return 'moderator';
	}
	return null;
};

/**
 * Steward authorization: whether `auth` reviews under `root` — the governing
 * root of `cell` — and `cell` is a pending or rejected contribution under it.
 *
 * The reviewer's read of a contribution its audience can't see: true when
 * `cell.root_id` is `root.id`, `cell.review_state` is exactly `'pending'` or
 * `'rejected'` (`cell_review_is_stewardable`), `root` is not soft-deleted,
 * and `root_reviewer` admits `auth` on `root` (a global admin, the root's
 * owner, or a moderator of the root). Unauthenticated callers are never
 * stewards. An admitted contribution later narrowed to private is not
 * stewarded — it reads like any cell its author narrowed.
 *
 * Not part of `can_view_cell`: the steward arm admits only where a reviewer
 * works (`auth/cell_steward.ts` names the sites), so the relation gates, clone,
 * contribution parents, and the grant paths keep the narrower predicate. The
 * review queues' SQL steward arm (`query_cell_list`, `query_cell_proposal_list`)
 * is its twin.
 *
 * @param auth - request context, or `null` for unauthenticated callers
 * @param cell - the contribution
 * @param root - the cell's governing root
 * @param roles - the role registry, for its `moderator_roles`
 * @returns whether the caller stewards the contribution
 */
export const can_steward_cell = (
	auth: RequestContext | null,
	cell: CellRow,
	root: CellRow,
	roles: RoleRegistry
): boolean =>
	auth !== null &&
	cell.root_id === root.id &&
	cell_review_is_stewardable(cell.review_state) &&
	root.deleted_at === null &&
	root_reviewer(auth, root, roles) !== null;
