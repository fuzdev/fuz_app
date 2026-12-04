/**
 * The scope rules every grant verb holds a scoped grant or offer to, beside
 * whatever the mounting's `authorize` decides — so no custom policy can skip
 * them:
 *
 * - **the kind applies** (`grant_scope_kind_applies`): a registered scope kind
 *   the role lists in `RoleSpec.applicable_scope_kinds` — and, for a role with
 *   a `RoleSpec.scope_authority`, never the global scope. Read from the
 *   registry alone, so `role_grant_offer_create` and `role_grant_assign`
 *   refuse it before any read (`role_grant_scope_kind_not_applicable`).
 * - **the scope exists** (`grant_scope_exists`): the kind's
 *   `ScopeKindMeta.exists`, run after the caller's `authorize` admits the
 *   grant, under the scope lock shared, so a caller refused the grant never
 *   learns whether the scope exists (`role_grant_scope_not_found`). A pending
 *   offer is held to both again at accept and at its grantor's next revoke
 *   (`OfferGrantorCheck`), so an offer at a scope torn down since refuses
 *   rather than minting a grant there.
 *
 * A kind whose scopes are cells (`create_cell_scope_kind`) is torn down by
 * the `cell_delete` of its scope (`cell_kind_is_scope`).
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
 * Whether `role` may be granted at `scope_kind`: a global grant (`null`) may
 * unless the role declares a `RoleSpec.scope_authority` (an authority over a
 * scope means nothing held globally); a scoped one only at a registered kind
 * the role lists in its `applicable_scope_kinds`. A builtin role lists none,
 * so it is global-only here too. Twin of the Rust
 * `RoleRegistry::scope_kind_applies`.
 *
 * @param roles - the mounting's role registry
 * @param role - the role granted
 * @param scope_kind - the grant's scope kind, `null` for global
 * @returns whether the kind applies
 */
export const grant_scope_kind_applies = (
	roles: RoleRegistry,
	role: string,
	scope_kind: string | null
): boolean => {
	const spec = roles.role_specs.get(role);
	if (scope_kind === null) return spec?.scope_authority === undefined;
	return roles.scope_kinds.has(scope_kind) && !!spec?.applicable_scope_kinds?.includes(scope_kind);
};

/**
 * Whether a grant's scope exists — its kind's `ScopeKindMeta.exists`; a global
 * grant (`scope_id` null) has no scope to check. An unregistered kind answers
 * `false` (fail closed; the verbs refuse one earlier, by
 * `grant_scope_kind_applies`). Twin of the Rust `RoleRegistry::scope_exists`.
 *
 * @param deps - the request's transaction
 * @param roles - the mounting's role registry
 * @param scope_kind - the grant's scope kind
 * @param scope_id - the grant's scope
 * @returns whether the scope exists
 * @throws Error when the resolver fails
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
 * Its `cell_kind` makes the `cell_delete` action a scope teardown
 * (`cell_kind_is_scope`): the delete takes the cell's scope lock exclusive
 * before its row (`query_cell_delete` alone takes none), so a grant, an assign
 * or an accept racing it either commits first or reads the cell deleted, then
 * revokes every active grant at the cell and supersedes every pending offer
 * there, reason `scope_destroyed` (`query_role_grant_revoke_for_scope`). Only
 * the deleted cell is torn down: a delete is not recursive, so a scope cell
 * beneath it stays live with its grants.
 *
 * @param cell_kind - the `cell.kind` every scope of the scope kind has
 * @param options - the kind's other metadata (`description`)
 * @returns the scope kind's metadata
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
 * a cell's scope down in its transaction — every active grant at the cell
 * revoked and every pending offer superseded, reason `scope_destroyed`
 * (`query_role_grant_revoke_for_scope`). Twin of the Rust
 * `RoleRegistry::cell_kind_is_scope`.
 *
 * @param roles - the mounting's role registry
 * @param cell_kind - the deleted cell's `kind`
 * @returns whether the cell is a scope
 */
export const cell_kind_is_scope = (roles: RoleRegistry, cell_kind: string): boolean => {
	for (const meta of roles.scope_kinds.values()) {
		if (meta.cell_kind === cell_kind) return true;
	}
	return false;
};
