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

const RPC_PATH = '/api/rpc';
const session_cookie_name = '__Host-test_session';

const setup_test = default_in_process_setup({
	session_cookie_name,
	create_route_specs: () => [],
	rpc_endpoints: (ctx) => [
		{
			path: RPC_PATH,
			actions: [
				...create_standard_rpc_actions(ctx.deps, { login_account_rate_limiter: null }),
				...create_actor_lookup_actions(ctx.deps)
			]
		}
	]
});

describe_actor_lookup_cross_tests({
	setup_test,
	rpc_path: RPC_PATH
});
