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

import { assert } from 'vitest';

import { default_in_process_setup } from '#lib/testing/cross_backend/in_process_setup.ts';
import { describe_origin_cross_tests } from '#lib/testing/cross_backend/origin.ts';
import type { SetupTest } from '#lib/testing/cross_backend/setup.ts';
import type { FetchTransport } from '#lib/testing/transports/fetch_transport.ts';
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

// the in-process session headers carry `TEST_ORIGIN`, which the origin check
// also passes, so the 200 alone doesn't show that the suite sent no `Origin`
const setup_test_origin_free: SetupTest = async () => {
	const fixture = await setup_test();
	return {
		...fixture,
		fresh_transport: (options): FetchTransport => {
			const transport = fixture.fresh_transport(options);
			const checked = async (url: string, init: RequestInit): Promise<Response> => {
				assert.isFalse(new Headers(init.headers).has('origin'), 'the request must send no Origin');
				return transport(url, init);
			};
			return Object.assign(checked, { cookies: transport.cookies });
		}
	};
};

describe_origin_cross_tests({
	setup_test: setup_test_origin_free,
	rpc_path: RPC_PATH
});
