/**
 * In-process leg of the Origin-verification parity suite.
 *
 * Runs `describe_origin_cross_tests` against the in-process Hono app (no
 * process boundary), so the absent-Origin → pass contract is verified under a
 * plain `gro test` — the cross-process leg (`spine_suites.cross.test.ts`)
 * additionally drives the TS spine binary + Rust `testing_spine_stub` over
 * real HTTP behind `FUZ_TEST_CROSS_BACKEND=1`. The disallowed-Origin → 403
 * side is the front-door table's (`transport_composition_parity.db.test.ts`).
 *
 * @module
 */

import { default_in_process_setup } from '#lib/testing/cross_backend/in_process_setup.ts';
import { describe_origin_cross_tests } from '#lib/testing/cross_backend/origin.ts';
import { create_standard_rpc_actions } from '#lib/auth/standard_rpc_actions.ts';

const RPC_PATH = '/api/rpc';
const session_cookie_name = '__Host-test_session';

const setup_test = default_in_process_setup({
	session_cookie_name,
	create_route_specs: () => [],
	rpc_endpoints: (ctx) => [
		{
			path: RPC_PATH,
			actions: create_standard_rpc_actions(ctx.deps, { login_account_rate_limiter: null })
		}
	]
});

describe_origin_cross_tests({
	setup_test,
	rpc_path: RPC_PATH
});
