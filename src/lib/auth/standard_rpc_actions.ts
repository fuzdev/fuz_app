/**
 * Combined admin + role-grant-offer + account RPC actions for fuz_app consumers.
 *
 * The canonical "standard" RPC surface: every stock fuz_app RPC action a
 * typical web consumer wants on one endpoint. Consumers that want a
 * narrower surface drop down to the per-domain factories directly
 * (`create_admin_actions` / `create_role_grant_offer_actions` /
 * `create_account_actions`).
 *
 * Option routing: shared `roles` flows to both admin and role-grant-offer;
 * `default_ttl_ms`, `authorize` and `reauthorize` go to role-grant-offer only; `max_tokens`
 * goes to account only. `deps.connection_closer` is read by admin, account,
 * and role-grant-offer, whose revocation handlers close live connections
 * through it. WS notifications go through each handler context's
 * `notification_sender`, which the dispatcher supplies.
 *
 * Paired with `create_admin_rpc_adapters` on the UI side.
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

/**
 * Options for `create_standard_rpc_actions`.
 *
 * Composes `AdminActionOptions` (`roles`, `login_account_rate_limiter`),
 * `RoleGrantOfferActionOptions` (`roles`, `default_ttl_ms`, `authorize`, `reauthorize`), and
 * `AccountActionOptions` (`max_tokens`). `roles` is shared between admin
 * and role-grant-offer — the caller supplies it once and the helper threads
 * the same reference to both.
 */
export interface StandardRpcActionsOptions
	extends AdminActionOptions, RoleGrantOfferActionOptions, AccountActionOptions {}

/**
 * Build the combined admin + role-grant-offer + account RPC action set.
 *
 * Spreads `create_admin_actions(deps, {roles})`,
 * `create_role_grant_offer_actions(deps, {roles, default_ttl_ms, authorize, reauthorize})`,
 * and `create_account_actions(deps, {max_tokens})`. The shared `roles`
 * option flows to admin + role-grant-offer.
 *
 * @param deps - `RevokingActionFactoryDeps`: `log`, `audit`, `connection_closer`
 * @param options - role registry, role-grant-offer config, account config
 * @returns RPC actions to pass as `rpc_endpoints` or spread into `create_rpc_endpoint`
 */
export const create_standard_rpc_actions = (
	deps: RevokingActionFactoryDeps,
	options: StandardRpcActionsOptions
): Array<RpcAction> => [
	...create_admin_actions(deps, options),
	...create_role_grant_offer_actions(deps, options),
	...create_account_actions(deps, options)
];
