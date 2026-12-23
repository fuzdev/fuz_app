/**
 * The standard RPC surface: the admin, role-grant-offer, and account actions in
 * one list. For a narrower surface, use the per-domain factories directly
 * (`create_admin_actions` / `create_role_grant_offer_actions` /
 * `create_account_actions`).
 *
 * @module
 */

import { create_admin_actions, type AdminActionOptions } from './admin_actions.ts';
import {
	create_role_grant_offer_actions,
	type RoleGrantOfferActionOptions
} from './role_grant_offer_actions.ts';
import { create_account_actions, type AccountActionOptions } from './account_actions.ts';
import type { RevokingActionFactoryDeps } from './deps.ts';
import type { RpcAction } from '../actions/action_types.ts';

/** `roles` goes to both the admin and the role-grant-offer actions. */
export interface StandardRpcActionsOptions
	extends AdminActionOptions, RoleGrantOfferActionOptions, AccountActionOptions {}

/**
 * Build the admin, role-grant-offer, and account actions, to spread into one RPC
 * endpoint's `actions` beside a consumer's own.
 *
 * @throws Error when given a `max_tokens` that is neither `null` nor a positive safe integer
 */
export const create_standard_rpc_actions = (
	deps: RevokingActionFactoryDeps,
	options: StandardRpcActionsOptions
): Array<RpcAction> => [
	...create_admin_actions(deps, options),
	...create_role_grant_offer_actions(deps, options),
	...create_account_actions(deps, options)
];
