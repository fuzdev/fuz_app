import '../assert_dev_env.ts';

/**
 * Cross-backend suite for the effect of the `open_signup` app setting
 * (`docs/security.md` §Signup). An anonymous signup without an invite succeeds
 * once an admin turns the setting on (`app_settings_update`), and is refused
 * 403 `no_matching_invite` once it is turned off again.
 *
 * It signs up at `SPINE_ACCOUNT_SIGNUP_PATH`. It runs against one process, so
 * it doesn't show that another process sees the change.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { app_settings_update_action_spec } from '../../auth/admin_action_specs.ts';
import { ERROR_NO_MATCHING_INVITE } from '../../http/error_schemas.ts';
import type { RpcPathCrossSuiteOptions } from './setup.ts';
import { SPINE_ACCOUNT_SIGNUP_PATH, SPINE_RPC_PATH } from './spine_surface_constants.ts';

export type AppSettingsCrossTestOptions = RpcPathCrossSuiteOptions;

/** A password that satisfies the creation-strength schema (min 12). */
const SIGNUP_PASSWORD = 'securepassword123';

const update_envelope = (open_signup: boolean, id: string): string =>
	JSON.stringify({
		jsonrpc: '2.0',
		method: app_settings_update_action_spec.method,
		params: { open_signup },
		id
	});

export const describe_app_settings_cross_tests = (options: AppSettingsCrossTestOptions): void => {
	const { setup_test } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	describe('app_settings open_signup effect', () => {
		test('admin enables open_signup → anonymous signup without invite succeeds', async () => {
			const fixture = await setup_test();

			const enable = await fixture.transport(rpc_path, {
				method: 'POST',
				headers: { ...fixture.create_session_headers(), 'content-type': 'application/json' },
				body: update_envelope(true, 'enable-open-signup')
			});
			assert.strictEqual(enable.status, 200, 'admin app_settings_update must succeed');

			const res = await fixture.fresh_transport()(SPINE_ACCOUNT_SIGNUP_PATH, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ username: 'open_signup_user', password: SIGNUP_PASSWORD })
			});
			assert.strictEqual(res.status, 200, 'open signup must admit an anonymous account');
			const body = (await res.json()) as { ok?: unknown };
			assert.strictEqual(body.ok, true, 'signup response reports success');
		});

		test('admin disables open_signup → anonymous signup is refused (no_matching_invite)', async () => {
			const fixture = await setup_test();

			// Enable then disable so the assertion proves the *flip back* takes
			// effect, not merely the closed default.
			const enable = await fixture.transport(rpc_path, {
				method: 'POST',
				headers: { ...fixture.create_session_headers(), 'content-type': 'application/json' },
				body: update_envelope(true, 'enable-before-disable')
			});
			assert.strictEqual(enable.status, 200, 'admin app_settings_update (enable) must succeed');

			const disable = await fixture.transport(rpc_path, {
				method: 'POST',
				headers: { ...fixture.create_session_headers(), 'content-type': 'application/json' },
				body: update_envelope(false, 'disable-open-signup')
			});
			assert.strictEqual(disable.status, 200, 'admin app_settings_update (disable) must succeed');

			const res = await fixture.fresh_transport()(SPINE_ACCOUNT_SIGNUP_PATH, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ username: 'closed_signup_user', password: SIGNUP_PASSWORD })
			});
			assert.strictEqual(
				res.status,
				403,
				'closed signup must refuse a no-invite anonymous account'
			);
			const body = (await res.json()) as { error?: unknown };
			assert.strictEqual(
				body.error,
				ERROR_NO_MATCHING_INVITE,
				'rejection carries the no-matching-invite reason'
			);
		});
	});
};
