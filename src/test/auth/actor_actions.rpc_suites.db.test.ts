/**
 * Composable RPC suite coverage for the opt-in `actor_lookup` and
 * `actor_search` actions, which `create_standard_rpc_actions` leaves out, on
 * one endpoint. What the suites can't see of each is in
 * ./actor_lookup_actions.db.test.ts and ./actor_search_actions.db.test.ts.
 *
 * @module
 */

import { Logger } from '@fuzdev/fuz_util/log.ts';

import { create_test_app_surface_spec } from '#lib/testing/stubs.ts';
import { describe_rpc_attack_surface_tests } from '#lib/testing/rpc_attack_surface.ts';
import { describe_rpc_round_trip_tests } from '#lib/testing/rpc_round_trip.ts';
import { default_in_process_suite_options } from '#lib/testing/cross_backend/in_process_setup.ts';
import { create_actor_lookup_actions } from '#lib/auth/actor_lookup_actions.ts';
import { create_actor_search_actions } from '#lib/auth/actor_search_actions.ts';
import { ROLE_ADMIN, ROLE_KEEPER } from '#lib/auth/role_schema.ts';

const log = new Logger('test', { level: 'off' });

const options = {
	session_cookie_name: '__Host-test_actor_actions_rpc',
	create_route_specs: () => [],
	rpc_endpoints: [
		{
			path: '/api/rpc',
			actions: [...create_actor_lookup_actions({ log }), ...create_actor_search_actions({ log })]
		}
	]
};

describe_rpc_attack_surface_tests({
	surface_source: create_test_app_surface_spec(options),
	roles: [ROLE_ADMIN, ROLE_KEEPER]
});

describe_rpc_round_trip_tests(default_in_process_suite_options(options));
