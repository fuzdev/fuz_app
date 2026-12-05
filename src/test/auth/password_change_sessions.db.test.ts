/**
 * Integration test verifying password change revokes all sessions
 * and subsequent auth flows work correctly.
 *
 * Exercises the full pipeline: login 3 times → change password →
 * verify all sessions revoked → login with new password succeeds.
 *
 * @module
 */

import { describe, test, assert, beforeAll, afterAll } from 'vitest';

import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import { check_db_invariants_after_suite } from '#lib/testing/db_invariants.ts';
import { TEST_ORIGIN } from '#lib/testing/test_origin.ts';
import { DEFAULT_TEST_PASSWORD } from '#lib/testing/test_credentials.ts';
import { create_account_route_specs } from '#lib/auth/account_routes.ts';
import { create_account_actions } from '#lib/auth/account_actions.ts';
import { account_verify_action_spec } from '#lib/auth/account_action_specs.ts';
import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import { prefix_route_specs } from '#lib/http/route_spec.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import { query_session_list_for_account } from '#lib/auth/session_queries.ts';

const session_cookie_name = '__Host-test_session';
const RPC_PATH = '/api/rpc';

describe('password change multi-session invalidation', () => {
	let test_app: TestApp;

	beforeAll(async () => {
		test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: (ctx) => [
				...prefix_route_specs(
					'/api/account',
					create_account_route_specs(ctx.deps, {
						session_cookie_name,
						login_ip_rate_limiter: ctx.login_ip_rate_limiter,
						login_account_rate_limiter: ctx.login_account_rate_limiter,
						login_success_rate_limiter: ctx.login_success_rate_limiter,
						login_fail_floor_ms: 0
					})
				),
				...create_rpc_endpoint({
					record_role_snapshot_refusal: null,
					notification_sender: ctx.deps.notification_sender,
					action_ip_rate_limiter: null,
					action_account_rate_limiter: null,
					action_mutation_rate_limiter: null,
					action_method_rate_limiters: new Map(),
					path: RPC_PATH,
					actions: create_account_actions({
						log: ctx.deps.log,
						audit: ctx.deps.audit,
						connection_closer: ctx.deps.connection_closer
					}),
					log: ctx.deps.log
				})
			]
		});
	});

	// the app is built in `beforeAll`, outside any test, so it is checked
	// once the describe's tests are done, ahead of the cleanup
	// eslint-disable-next-line no-empty-pattern
	afterAll(async ({}, suite) => {
		try {
			await check_db_invariants_after_suite(suite, test_app);
		} finally {
			await test_app.cleanup();
		}
	});

	test('all sessions are revoked after password change', async () => {
		const login_headers = {
			'Content-Type': 'application/json',
			host: 'localhost',
			origin: TEST_ORIGIN
		};

		// Log in 3 times to create 3 sessions (capturing each Set-Cookie)
		const session_cookies: Array<string> = [];
		for (let i = 0; i < 3; i++) {
			const res = await test_app.app.request('/api/account/login', {
				method: 'POST',
				headers: login_headers,
				body: JSON.stringify({ username: 'keeper', password: DEFAULT_TEST_PASSWORD })
			});
			assert.strictEqual(res.status, 200, `login ${i + 1} should succeed`);
			const set_cookie = res.headers.get('set-cookie');
			assert.ok(set_cookie, `login ${i + 1} should set a cookie`);
			session_cookies.push(set_cookie.split(';')[0]!);
		}

		// Use the first session to POST /password with correct current + new password
		const change_res = await test_app.app.request('/api/account/password', {
			method: 'POST',
			headers: {
				...login_headers,
				cookie: session_cookies[0]!
			},
			body: JSON.stringify({
				current_password: DEFAULT_TEST_PASSWORD,
				new_password: 'new-password-456789'
			})
		});
		assert.strictEqual(change_res.status, 200);
		const change_body = await change_res.json();

		// Verify sessions_revoked count (1 bootstrap + 3 logins = 4)
		assert.strictEqual(change_body.ok, true);
		assert.strictEqual(change_body.sessions_revoked, 4);

		// Verify all 3 login session cookies are now invalid
		for (let i = 0; i < 3; i++) {
			const verify_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_verify_action_spec,
				params: undefined,
				headers: { cookie: session_cookies[i]! }
			});
			assert.strictEqual(verify_res.status, 401, `session ${i + 1} should be revoked`);
			assert.ok(!verify_res.ok, `session ${i + 1} RPC should not succeed`);
		}

		// Verify DB state: zero session rows remain (transaction atomicity)
		const remaining_sessions = await query_session_list_for_account(
			{ db: test_app.backend.deps.db },
			test_app.backend.account.id
		);
		assert.strictEqual(
			remaining_sessions.length,
			0,
			'no session rows should remain after password change'
		);

		// Verify login works with the new password
		const new_login_res = await test_app.app.request('/api/account/login', {
			method: 'POST',
			headers: login_headers,
			body: JSON.stringify({ username: 'keeper', password: 'new-password-456789' })
		});
		assert.strictEqual(new_login_res.status, 200, 'login with new password should succeed');

		// Verify login with old password fails
		const old_login_res = await test_app.app.request('/api/account/login', {
			method: 'POST',
			headers: login_headers,
			body: JSON.stringify({ username: 'keeper', password: DEFAULT_TEST_PASSWORD })
		});
		assert.strictEqual(old_login_res.status, 401, 'login with old password should fail');
	});
});
