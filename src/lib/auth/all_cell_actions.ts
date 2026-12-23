import type { RpcAction } from '../actions/action_types.ts';
import { create_cell_actions, type CellActionDeps } from './cell_actions.ts';
import {
	create_cell_grant_actions,
	type CellGrantCreateAuthorize,
	type CellGrantRevokeAuthorize
} from './cell_grant_actions.ts';
import { create_cell_field_actions } from './cell_field_actions.ts';
import { create_cell_member_actions } from './cell_member_actions.ts';
import { create_cell_audit_actions } from './cell_audit_actions.ts';
import type { RoleRegistry } from './role_schema.ts';

export type AllCellActionDeps = CellActionDeps & {
	/**
	 * Narrows the grants a manager may make (`CellGrantCreateAuthorize`). Omitted, only
	 * `cell_grant_create`'s own checks apply.
	 */
	authorize_grant_create?: CellGrantCreateAuthorize;
	/**
	 * Lets a scope's steward revoke (`CellGrantRevokeAuthorize`). Omitted, only a manager
	 * and an actor-shaped grant's own actor may.
	 */
	authorize_grant_revoke?: CellGrantRevokeAuthorize;
};

export interface AllCellActionsOptions {
	/**
	 * The registry the server's other actions are built over. `cell_delete` reads its scope
	 * kinds (`CellActionsOptions.roles`), and `cell_grant_create` refuses a role that isn't
	 * in it.
	 */
	readonly roles: RoleRegistry;
}

/**
 * Create the handlers of `all_cell_action_specs`: the cell verbs, `cell_clone` included,
 * with the grant, field, member, and audit verbs.
 *
 * A server that mounts the whole cell layer, over HTTP or WebSocket, takes this and not
 * the factories it combines, so that its mounts expose the same verbs.
 */
export const create_all_cell_actions = (
	deps: AllCellActionDeps,
	options: AllCellActionsOptions
): Array<RpcAction> => [
	...create_cell_actions(deps, options),
	...create_cell_grant_actions({ ...deps, roles: options.roles }),
	...create_cell_field_actions(deps),
	...create_cell_member_actions(deps),
	...create_cell_audit_actions()
];
