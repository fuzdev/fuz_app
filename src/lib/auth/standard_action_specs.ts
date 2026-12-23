/**
 * The specs of the standard RPC surface (`auth/standard_rpc_actions.ts`), for a
 * frontend whose backend mounts it.
 *
 * Opt-in actions, such as the self-service role toggle, are in neither module. A
 * consumer that mounts them spreads their specs too
 * (`all_self_service_role_action_specs`).
 *
 * @module
 */

import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { all_admin_action_specs } from './admin_action_specs.ts';
import { all_role_grant_offer_action_specs } from './role_grant_offer_action_specs.ts';
import { all_account_action_specs } from './account_action_specs.ts';

/**
 * The specs of the actions `create_standard_rpc_actions` builds (admin,
 * role-grant-offer, and account), for the `specs` of `create_frontend_rpc_client`.
 */
export const all_standard_action_specs: ReadonlyArray<RequestResponseActionSpec> = [
	...all_admin_action_specs,
	...all_role_grant_offer_action_specs,
	...all_account_action_specs
];
