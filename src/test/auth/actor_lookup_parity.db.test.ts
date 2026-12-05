/**
 * In-process leg of the `actor_lookup` parity suite.
 *
 * Runs `describe_actor_lookup_cross_tests` against the in-process Hono app (no
 * process boundary), so the auth gate / populated round trip / input-bound
 * contract is verified under a plain `gro test` — the cross-process leg
 * (`spine_suites.cross.test.ts`) additionally drives the TS spine binary +
 * Rust `testing_spine_stub` over real HTTP behind `FUZ_TEST_CROSS_BACKEND=1`.
 *
 * `actor_lookup` is opt-in (not in `create_standard_rpc_actions`), so the
 * endpoint mounts `create_actor_lookup_actions` alongside the standard bundle
 * — mirroring how the spine binary live-mounts it.
 *
 * @module
 */

import { default_in_process_setup } from '#lib/testing/cross_backend/in_process_setup.ts';
import { describe_actor_lookup_cross_tests } from '#lib/testing/cross_backend/actor_lookup.ts';
import { create_standard_rpc_actions } from '#lib/auth/standard_rpc_actions.ts';
import { create_actor_lookup_actions } from '#lib/auth/actor_lookup_actions.ts';
import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { RouteSpec } from '#lib/http/route_spec.ts';

const RPC_PATH = '/api/rpc';
const session_cookie_name = '__Host-test_session';

const setup_test = default_in_process_setup({
	session_cookie_name,
	create_route_specs: (ctx: AppServerContext): Array<RouteSpec> =>
		create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: ctx.deps.notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: RPC_PATH,
			actions: [
				...create_standard_rpc_actions(ctx.deps, { login_account_rate_limiter: null }),
				...create_actor_lookup_actions(ctx.deps)
			],
			log: ctx.deps.log
		})
});

describe_actor_lookup_cross_tests({
	setup_test,
	rpc_path: RPC_PATH
});
