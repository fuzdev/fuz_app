import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for a request with no `Origin`: it passes the
 * origin check. Non-browser clients (curl, a CLI, another server) send none, and
 * their credential is what controls them.
 *
 * A disallowed `Origin` → 403 `forbidden_origin`, on every transport, is the
 * front-door table's (`testing/cross_backend/transport_composition.ts`).
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { account_verify_action_spec } from '../../auth/account_action_specs.ts';
import { create_rpc_request_text } from '../rpc_helpers.ts';
import type { RpcPathCrossSuiteOptions } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';

export type OriginCrossTestOptions = RpcPathCrossSuiteOptions;

export const describe_origin_cross_tests = (options: OriginCrossTestOptions): void => {
	const { setup_test } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	describe('origin verification parity', () => {
		test('absent Origin → request passes (non-browser direct access)', async () => {
			const fixture = await setup_test();
			// No `Origin` at all: `origin: null` keeps a cross-process transport from
			// adding its default, and the in-process session headers carry one, so
			// only their cookie is sent.
			const { cookie } = fixture.create_session_headers();
			assert.ok(cookie, 'expected a session cookie');
			const res = await fixture.fresh_transport({ origin: null })(rpc_path, {
				method: 'POST',
				headers: { cookie, 'content-type': 'application/json' },
				body: create_rpc_request_text(account_verify_action_spec.method, undefined, 'no-origin')
			});
			assert.strictEqual(res.status, 200, 'absent Origin with a valid session must pass');
		});
	});
};
