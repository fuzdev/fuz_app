/**
 * The scope rules every grant verb holds a scoped grant or offer to, beside
 * whatever the mounting's `authorize` decides — so no custom policy can skip
 * them:
 *
 * - **the kind applies** (`grant_scope_kind_applies`): a registered scope kind
 *   the role lists in `RoleSpec.applicable_scope_kinds`, or the global scope.
 *   Read from the registry alone, so `role_grant_offer_create` and `role_grant_assign`
 *   refuse it before any read (`role_grant_scope_kind_not_applicable`).
 * - **the scope exists** (`grant_scope_exists`): the kind's
 *   `ScopeKindMeta.exists`, run after the caller's `authorize` admits the
 *   grant, under the scope lock shared, so a caller refused the grant never
 *   learns whether the scope exists (`role_grant_scope_not_found`). A pending
 *   offer is held to both again at accept and at its grantor's next revoke
 *   (`OfferGrantorCheck`), so an offer whose scope was deleted
 *   without a teardown refuses rather than minting a grant there.
 *
 * Twin of the Rust `fuz_auth::scope_kind` (`RoleRegistry::scope_kind_applies`,
 * `RoleRegistry::scope_exists`, `RoleRegistry::cell_kind_is_scope`).
 *
 * @module
 */

import type { QueryDeps } from '../db/query_deps.ts';
import { query_cell_live_of_kind } from '../db/cell_queries.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { RoleRegistry } from './role_schema.ts';
import type { ScopeKindMeta } from './scope_kind_schema.ts';

/**
 * Whether `role` may be granted at `scope_kind`: a global grant (`null`)
 * always may; a scoped one only at a registered kind
 * the role lists in its `applicable_scope_kinds`. A builtin role lists none,
 * so it is global-only here too. Twin of the Rust
 * `RoleRegistry::scope_kind_applies`.
 */
export const grant_scope_kind_applies = (
	roles: RoleRegistry,
	role: string,
	scope_kind: string | null
): boolean => {
	if (scope_kind === null) return true;
	const spec = roles.role_specs.get(role);
	return roles.scope_kinds.has(scope_kind) && !!spec?.applicable_scope_kinds?.includes(scope_kind);
};

/**
 * Whether a grant's scope exists, by its kind's `ScopeKindMeta.exists`. `true`
 * for a global grant (`scope_kind` or `scope_id` null). An unregistered kind
 * answers `false` (fail closed; the verbs refuse one earlier, by
 * `grant_scope_kind_applies`). Twin of the Rust `RoleRegistry::scope_exists`.
 *
 * @param deps - the request's transaction
 */
export const grant_scope_exists = async (
	deps: QueryDeps,
	roles: RoleRegistry,
	scope_kind: string | null,
	scope_id: Uuid | null
): Promise<boolean> => {
	if (scope_kind === null || scope_id === null) return true;
	const meta = roles.scope_kinds.get(scope_kind);
	if (!meta) return false;
	return meta.exists(deps, scope_id);
};

/**
 * A scope kind whose scopes are cells of one `kind` — a forum's spaces, a
 * cord's cords. A scope exists while its cell is live (not soft-deleted) and
 * of that kind (`query_cell_live_of_kind`), so another kind's cell id is no
 * scope of it. Twin of the Rust `fuz_cell::cell_scope::CellScopeExists`.
 *
 * Its `cell_kind` makes the `cell_delete` action a scope teardown: the delete's
 * transaction also revokes every unrevoked grant at the cell and supersedes every
 * pending offer there, reason `scope_destroyed`
 * (`query_role_grant_revoke_for_scope`). `query_cell_delete` alone does neither.
 * A delete isn't recursive, so a scope cell beneath the deleted one stays live
 * with its grants.
 *
 * @param cell_kind - the `cell.kind` every scope of the scope kind has
 * @param options - the kind's other metadata (`description`)
 */
export const create_cell_scope_kind = (
	cell_kind: string,
	options?: Pick<ScopeKindMeta, 'description'>
): ScopeKindMeta => ({
	...options,
	exists: (deps, scope_id) => query_cell_live_of_kind(deps, scope_id, cell_kind),
	cell_kind
});

/**
 * Whether a cell of `cell_kind` is a scope: some registered scope kind's
 * scopes are cells of it (`ScopeKindMeta.cell_kind`). `cell_delete` tears such
 * a cell's scope down (`create_cell_scope_kind`). Twin of the Rust
 * `RoleRegistry::cell_kind_is_scope`.
 */
export const cell_kind_is_scope = (roles: RoleRegistry, cell_kind: string): boolean => {
	for (const meta of roles.scope_kinds.values()) {
		if (meta.cell_kind === cell_kind) return true;
	}
	return false;
};
