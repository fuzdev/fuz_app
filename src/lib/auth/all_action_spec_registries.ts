/**
 * The auth domain's action-spec registries in one list, for tests and codegen that walk
 * them all.
 *
 * Don't build a server or a client from it: the self-service role and actor registries are
 * opt-in, and each registry added would widen the surface. Use `create_standard_rpc_actions`
 * or `all_standard_action_specs`, with the opt-ins you choose.
 *
 * Other registries are left out, such as the cell layer's (`all_cell_action_specs`) and the
 * protocol actions' (`protocol_action_specs`). A walker that needs one spreads it itself.
 *
 * @module
 */

import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { all_admin_action_specs } from './admin_action_specs.ts';
import { all_role_grant_offer_action_specs } from './role_grant_offer_action_specs.ts';
import { all_account_action_specs } from './account_action_specs.ts';
import { all_self_service_role_action_specs } from './self_service_role_action_specs.ts';
import { all_actor_lookup_action_specs } from './actor_lookup_action_specs.ts';
import { all_actor_search_action_specs } from './actor_search_action_specs.ts';

export interface FuzAuthActionSpecRegistry {
	/**
	 * The registry constant's name without `all_` and `_action_specs`, such as
	 * `'role_grant_offer'`.
	 */
	name: string;
	specs: ReadonlyArray<RequestResponseActionSpec>;
}

/**
 * The auth domain's action-spec registries, by name, for tests and codegen to walk and not
 * to mount. The cell layer's are left out (module doc).
 *
 * Add a new one here by hand: every walker skips a missing one, with no error.
 */
export const all_fuz_auth_action_spec_registries: ReadonlyArray<FuzAuthActionSpecRegistry> = [
	{ name: 'admin', specs: all_admin_action_specs },
	{ name: 'role_grant_offer', specs: all_role_grant_offer_action_specs },
	{ name: 'account', specs: all_account_action_specs },
	{ name: 'self_service_role', specs: all_self_service_role_action_specs },
	{ name: 'actor_lookup', specs: all_actor_lookup_action_specs },
	{ name: 'actor_search', specs: all_actor_search_action_specs }
];
