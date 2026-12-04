/**
 * The scope rules every grant verb holds a scoped grant or offer to, beside
 * whatever the mounting's `authorize` decides — so no custom policy can skip
 * them:
 *
 * - **the kind applies** (`grant_scope_kind_applies`): a registered scope kind
 *   the role lists in `RoleSpec.applicable_scope_kinds`. Read from the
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
 * Twin of the Rust `fuz_auth::scope_kind` (`RoleRegistry::scope_kind_applies`,
 * `RoleRegistry::scope_exists`).
 *
 * @module
 */

import type { QueryDeps } from '../db/query_deps.ts';
import { query_cell_live_of_kind } from '../db/cell_queries.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { RoleRegistry } from './role_schema.ts';
import type { ScopeExists } from './scope_kind_schema.ts';

/**
 * Whether `role` may be granted at `scope_kind`: a global grant (`null`)
 * always may; a scoped one only at a registered kind the role lists in its
 * `applicable_scope_kinds`. A builtin role lists none, so it is global-only
 * here too. Twin of the Rust `RoleRegistry::scope_kind_applies`.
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
): boolean =>
	scope_kind === null ||
	(roles.scope_kinds.has(scope_kind) &&
		!!roles.role_specs.get(role)?.applicable_scope_kinds?.includes(scope_kind));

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
 * The `cell_delete` action takes the cell's scope lock exclusive before its
 * row (`query_cell_delete` alone takes none), so a grant, an assign or an
 * accept racing it either commits first or reads the cell deleted. The delete
 * revokes nothing: what landed before it stays at the dead scope until a
 * teardown ends it (`query_role_grant_revoke_for_scope`).
 *
 * @param cell_kind - the `cell.kind` every scope of the scope kind has
 * @returns the scope kind's `exists`
 */
export const create_cell_scope_exists =
	(cell_kind: string): ScopeExists =>
	(deps, scope_id) =>
		query_cell_live_of_kind(deps, scope_id, cell_kind);
