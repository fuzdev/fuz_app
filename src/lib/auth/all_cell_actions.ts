import type { RpcAction } from '../actions/action_types.ts';
import { create_cell_actions, type CellActionDeps } from './cell_actions.ts';
import {
	create_cell_grant_actions,
	type CellGrantCreateAuthorize,
	type CellGrantRevokeAuthorize
} from './cell_grant_actions.ts';
import { create_cell_field_actions } from './cell_field_actions.ts';
import { create_cell_item_actions } from './cell_item_actions.ts';
import { create_cell_audit_actions } from './cell_audit_actions.ts';
import { create_cell_proposal_actions } from './cell_proposal_actions.ts';
import type { RoleRegistry } from './role_schema.ts';

/**
 * Dependencies for `create_all_cell_actions` — the CRUD factory's
 * `CellActionDeps` plus the grant factory's optional `authorize_grant_create`
 * and `authorize_grant_revoke`.
 */
export type AllCellActionDeps = CellActionDeps & {
	authorize_grant_create?: CellGrantCreateAuthorize;
	authorize_grant_revoke?: CellGrantRevokeAuthorize;
};

/**
 * Options for `create_all_cell_actions`.
 *
 * `roles` flows to the CRUD factory — `cell_delete` tears down a cell that is
 * a registered cell-backed scope (`cell_kind_is_scope`) — to the review
 * authority of the CRUD, proposal and audit factories (its
 * `moderator_roles`), and to the `cell_grant_*` sub-factory, which role-validates actor-shaped grants against
 * it, so callers thread their app's role schema (the same one
 * `create_standard_rpc_actions` takes).
 */
export interface AllCellActionsOptions {
	readonly roles: RoleRegistry;
}

/**
 * Build the full cell RPC action set — CRUD (`create_cell_actions`,
 * which also carries `cell_clone` and `cell_review`) + proposals and the
 * review record (`create_cell_proposal_actions`) + grant ACL + field + item
 * relations + per-cell audit — as a single handler-bound bundle.
 *
 * The handler-side twin of the `all_cell_action_specs` spec bundle and the
 * sibling of `create_standard_rpc_actions`. Assembling the cell factories
 * here means an HTTP-RPC mount and a WS mount (or two different backends)
 * can't silently diverge on which cell verbs they expose — the
 * `spine_method_coverage` reconciliation gate enforces that the spine's live
 * mount matches its coverage manifest, and this aggregator is the single list
 * every mount draws from.
 *
 * Distinct from `create_cell_actions` (the CRUD-only factory this bundles) —
 * reach for this whenever a backend mounts the complete cell layer.
 *
 * @param deps - `AllCellActionDeps` (`log`, `audit`, the optional `validate_data`,
 *   `authorize_contribution`, `authorize_grant_create`, and `authorize_grant_revoke`)
 * @param options - the role registry for the scope teardown, the review authority, and grant validation
 * @returns every cell `RpcAction`, in mount order
 */
export const create_all_cell_actions = (
	deps: AllCellActionDeps,
	options: AllCellActionsOptions
): Array<RpcAction> => [
	...create_cell_actions(deps, options),
	...create_cell_proposal_actions(deps, options),
	...create_cell_grant_actions({ ...deps, roles: options.roles }),
	...create_cell_field_actions(deps),
	...create_cell_item_actions(deps),
	...create_cell_audit_actions(options)
];
