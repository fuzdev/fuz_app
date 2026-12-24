import './assert_dev_env.ts';

/**
 * The standard integration suite for the fuz_app auth routes and RPC methods, run through
 * the backend's full middleware stack against a real database.
 *
 * It runs in-process or against a spawned backend, as `setup_test` decides.
 * `default_in_process_suite_options` builds the options for the first.
 *
 * @module
 */

import { describe, test, assert, afterAll } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';

import {
	find_auth_route,
	assert_response_matches_spec,
	assert_no_error_info_leakage,
	is_standard_integration_route,
	MIDDLEWARE_GATE_ERROR_CODES
} from './integration_helpers.ts';
import {
	find_rpc_action,
	rpc_call_for_spec,
	require_rpc_endpoint_path,
	resolve_rpc_endpoints_for_setup,
	type RpcEndpointsSuiteOption
} from './rpc_helpers.ts';
import {
	ErrorCoverageCollector,
	assert_error_coverage,
	DEFAULT_INTEGRATION_ERROR_COVERAGE,
	type UncoveredEntry
} from './error_coverage.ts';
import { is_public_auth } from '../http/auth_shape.ts';
import {
	account_verify_action_spec,
	account_session_find_action_spec,
	account_session_revoke_action_spec,
	account_session_revoke_all_action_spec,
	account_token_create_action_spec,
	account_token_find_action_spec,
	account_token_revoke_action_spec
} from '../auth/account_action_specs.ts';
import { invite_create_action_spec } from '../auth/admin_action_specs.ts';
import { LoginOutput, AccountStatusOutput } from '../auth/account_route_schema.ts';
import type { AppSurfaceSpec } from '../http/surface.ts';
import type { RouteSpec } from '../http/route_spec.ts';
import { requires, test_if, type BackendCapabilities } from './cross_backend/capabilities.ts';
import {
	assert_iso8601_seconds,
	assert_iso8601_seconds_nullable
} from './cross_backend/wire_shapes.ts';
import type { SetupTest } from './cross_backend/setup.ts';
import { DEFAULT_TEST_PASSWORD } from './test_credentials.ts';
import { create_test_request_headers, TEST_ORIGIN } from './test_origin.ts';
import { create_test_raw_api_token } from './entities.ts';

export interface StandardIntegrationTestOptions {
	/** Builds a test's fixture, with a fresh keeper on each call. Each test calls it once. */
	setup_test: SetupTest;
	/**
	 * The app's surface, whose route specs the tests find their routes in and whose error
	 * maps the responses are checked against. Built in TS whatever the backend is written in.
	 */
	surface_source: AppSurfaceSpec;
	/** The backend's capability flags. The suite reads `account_status`, whose test skips without it. */
	capabilities: BackendCapabilities;
	session_cookie_name: string;
	/**
	 * RPC endpoint specs, exactly one endpoint, for the account, session and token methods the
	 * suite calls.
	 *
	 * Read at setup for the endpoint's path and methods. A factory is called there with stub
	 * contexts and must give the same path and methods whatever the context
	 * (`resolve_rpc_endpoints_for_setup`). The backend behind `setup_test` serves the calls.
	 */
	rpc_endpoints: RpcEndpointsSuiteOption;
	/**
	 * The least share of the declared error paths the suite must observe on the routes it
	 * counts (`is_standard_integration_route`), less `MIDDLEWARE_GATE_ERROR_CODES`. `0` skips
	 * the assertion, for a small route set whose errors the suite mostly can't provoke.
	 *
	 * @default DEFAULT_INTEGRATION_ERROR_COVERAGE
	 */
	error_coverage_min?: number;
	/**
	 * Called once the tests have run, before the minimum is asserted, with the error paths
	 * `error_coverage_min` counts that they never observed. Asserting the exact set catches
	 * one covered code swapped for another, which a share can't.
	 */
	check_uncovered_errors?: (uncovered: Array<UncoveredEntry>) => void;
}

/**
 * Register the standard auth integration suite.
 *
 * It covers login and logout, the cookie's attributes, the login and account status bodies,
 * session and token revocation, password change, `Origin` and bearer handling, isolation
 * between accounts, error bodies, and the 415 for an untyped `POST`. The middleware gates
 * are a suite of their own, `describe_middleware_gate_tests`. Expired credentials aren't
 * covered.
 *
 * The app has to have:
 *
 * - `POST` login, logout and password routes. A test that needs a missing one fails, naming it.
 * - a keeper whose password is `DEFAULT_TEST_PASSWORD`, as the fixture producers give it
 * - for the signup tests, a public signup route, the `invite_create` method, a keeper with
 *   the admin role, and `open_signup` off. Without the route or the method they skip, with
 *   the reason.
 *
 * @throws Error at collection when `options.rpc_endpoints` doesn't hold exactly one endpoint
 */
export const describe_standard_integration_tests = (
	options: StandardIntegrationTestOptions
): void => {
	const route_specs = options.surface_source.route_specs;
	const rpc_endpoints_for_setup = resolve_rpc_endpoints_for_setup(
		options.rpc_endpoints,
		options.session_cookie_name
	);
	const rpc_path = require_rpc_endpoint_path(rpc_endpoints_for_setup);

	describe('standard_integration', () => {
		const cookie_name = options.session_cookie_name;

		const error_collector = new ErrorCoverageCollector(options.surface_source.route_error_maps);

		const is_suite_auth_route = (s: RouteSpec): boolean =>
			is_standard_integration_route(s, rpc_path);

		afterAll(() => {
			// bootstrap isn't counted, since no test here drives it
			const auth_routes = route_specs.filter(is_suite_auth_route);
			const scoped_routes = auth_routes.length > 0 ? auth_routes : route_specs;
			const filter = { ignore_codes: MIDDLEWARE_GATE_ERROR_CODES };
			options.check_uncovered_errors?.(error_collector.uncovered(scoped_routes, filter));
			assert_error_coverage(error_collector, scoped_routes, {
				...filter,
				min_coverage: options.error_coverage_min ?? DEFAULT_INTEGRATION_ERROR_COVERAGE
			});
		});

		// --- 1. Login/logout lifecycle ---

		describe('login/logout lifecycle', () => {
			test('login with correct credentials returns 200 with Set-Cookie', async () => {
				const fixture = await options.setup_test();
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(
					login_route,
					'Expected POST /login route — ensure create_route_specs includes account routes'
				);

				const res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: fixture.account.username,
						password: DEFAULT_TEST_PASSWORD
					})
				});

				assert.strictEqual(res.status, 200);
				const body = await res.json();
				assert.strictEqual(body.ok, true);

				const set_cookie = res.headers.get('set-cookie');
				assert.ok(set_cookie, 'Expected Set-Cookie header');
				assert.ok(set_cookie.includes(`${cookie_name}=`), `Expected ${cookie_name} cookie`);
			});

			test('login with wrong password returns 401', async () => {
				const fixture = await options.setup_test();
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(
					login_route,
					'Expected POST /login route — ensure create_route_specs includes account routes'
				);

				const res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: fixture.account.username,
						password: 'wrong-password'
					})
				});

				assert.strictEqual(res.status, 401);
				const body = await res.clone().json();
				assert.strictEqual(body.error, 'invalid_credentials');
				await error_collector.assert_and_record(route_specs, 'POST', login_route.path, res);
			});

			test('login with nonexistent user returns 401', async () => {
				const fixture = await options.setup_test();
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(
					login_route,
					'Expected POST /login route — ensure create_route_specs includes account routes'
				);

				const res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: 'nonexistent_user',
						password: DEFAULT_TEST_PASSWORD
					})
				});

				assert.strictEqual(res.status, 401);
				const body = await res.clone().json();
				assert.strictEqual(body.error, 'invalid_credentials');
				await error_collector.assert_and_record(route_specs, 'POST', login_route.path, res);
			});

			test('login trims whitespace from username', async () => {
				const fixture = await options.setup_test();
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(
					login_route,
					'Expected POST /login route — ensure create_route_specs includes account routes'
				);

				const res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: `  ${fixture.account.username}  `,
						password: DEFAULT_TEST_PASSWORD
					})
				});

				assert.strictEqual(res.status, 200);
				const body = await res.json();
				assert.strictEqual(body.ok, true);
			});

			test('full cycle: login → verify → logout → verify fails', async () => {
				const fixture = await options.setup_test();
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				const logout_route = find_auth_route(route_specs, '/logout', 'POST');
				assert.ok(
					login_route,
					'Expected POST /login route — ensure create_route_specs includes account routes'
				);
				assert.ok(
					logout_route,
					'Expected POST /logout route — ensure create_route_specs includes account routes'
				);

				// Login
				const login_res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: fixture.account.username,
						password: DEFAULT_TEST_PASSWORD
					})
				});
				assert.strictEqual(login_res.status, 200);

				// Extract cookie from Set-Cookie
				const set_cookie = login_res.headers.get('set-cookie');
				assert.ok(set_cookie);
				const cookie_match = new RegExp(`${cookie_name}=([^;]+)`).exec(set_cookie);
				assert.ok(cookie_match?.[1]);
				const login_cookie = cookie_match[1];

				const create_headers = () =>
					create_test_request_headers({
						cookie: `${cookie_name}=${login_cookie}`
					});

				// Verify works
				const verify_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: create_headers()
				});
				assert.strictEqual(verify_res.status, 200);

				// Logout
				const logout_res = await fixture.transport(logout_route.path, {
					method: 'POST',
					headers: { ...create_headers(), 'content-type': 'application/json' }
				});
				assert.strictEqual(logout_res.status, 200);
				const logout_body = await logout_res.json();
				assert.strictEqual(logout_body.ok, true);
				assert.strictEqual(
					logout_body.username,
					fixture.account.username,
					'Logout response should include the username'
				);

				// Verify fails after logout (session revoked)
				const verify_after = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: create_headers()
				});
				assert.strictEqual(verify_after.status, 401);
			});
		});

		// --- 1b. Login response body identity (account enumeration prevention) ---

		describe('login response body identity', () => {
			test('nonexistent user and wrong password responses are structurally identical', async () => {
				const fixture = await options.setup_test();
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(
					login_route,
					'Expected POST /login route — ensure create_route_specs includes account routes'
				);

				const make_login = (username: string, password: string) =>
					fixture.transport(login_route.path, {
						method: 'POST',
						headers: create_test_request_headers({
							'content-type': 'application/json'
						}),
						body: JSON.stringify({ username, password })
					});

				// wrong password for existing user
				const wrong_pw_res = await make_login(fixture.account.username, 'wrong-password-999');
				assert.strictEqual(wrong_pw_res.status, 401);
				const wrong_pw_body = await wrong_pw_res.json();

				// nonexistent user
				const no_user_res = await make_login('nonexistent_user_xyz', 'any-password');
				assert.strictEqual(no_user_res.status, 401);
				const no_user_body = await no_user_res.json();

				// same keys, same error code, no extra fields
				const wrong_pw_keys = Object.keys(wrong_pw_body).sort();
				const no_user_keys = Object.keys(no_user_body).sort();
				assert.deepStrictEqual(
					wrong_pw_keys,
					no_user_keys,
					'Response keys must be identical to prevent account enumeration'
				);
				assert.strictEqual(
					wrong_pw_body.error,
					no_user_body.error,
					'Error codes must be identical'
				);
			});

			// strict, so a backend that adds a field such as `username` fails
			test('successful login body strict-parses against LoginOutput', async () => {
				const fixture = await options.setup_test();
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(
					login_route,
					'Expected POST /login route — ensure create_route_specs includes account routes'
				);

				const res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: fixture.account.username,
						password: DEFAULT_TEST_PASSWORD
					})
				});
				assert.strictEqual(res.status, 200);
				const body = await res.json();
				parse_or_throw(LoginOutput, body);
			});
		});

		// --- 1b. Account status body (strict schema) ---

		describe('account status response body', () => {
			// strict, so a missing or extra field at any level fails
			test_if(
				requires(options.capabilities, ['account_status']),
				'authenticated status body strict-parses against AccountStatusOutput',
				async () => {
					const fixture = await options.setup_test();
					const login_route = find_auth_route(route_specs, '/login', 'POST');
					assert.ok(
						login_route,
						'Expected POST /login route — ensure create_route_specs includes account routes'
					);
					// `/status` is the sibling of `/login` under the same account prefix, and isn't a
					// `RestAuthRouteSuffix`
					const status_path = login_route.path.replace(/\/login$/, '/status');

					const res = await fixture.transport(status_path, {
						method: 'GET',
						headers: fixture.create_session_headers({ host: 'localhost' })
					});
					assert.strictEqual(
						res.status,
						200,
						`expected 200 from ${status_path} — capabilities.account_status is true, so the ` +
							`account surface must bundle GET /status. A 404 means the backend declares the ` +
							`capability but doesn't mount the route.`
					);
					const body = await res.json();
					const parsed = parse_or_throw(AccountStatusOutput, body);
					assert.ok(parsed.actor, 'single-actor keeper must resolve a non-null actor');
					assert.ok(
						parsed.role_grants.length > 0,
						'single-actor keeper must have populated role_grants'
					);
					// Byte-shape gate: `iso_datetime` accepts a millisecond stamp too,
					// so the schema parse above can't tell the two spines apart.
					assert_iso8601_seconds(parsed.account.created_at, 'account.created_at');
					for (const grant of parsed.role_grants) {
						assert_iso8601_seconds(grant.created_at, 'role_grant.created_at');
						assert_iso8601_seconds_nullable(grant.expires_at, 'role_grant.expires_at');
					}
				}
			);
		});

		// --- 2. Cookie attributes ---

		describe('cookie attributes', () => {
			test('session cookie has secure attributes', async () => {
				const fixture = await options.setup_test();
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(
					login_route,
					'Expected POST /login route — ensure create_route_specs includes account routes'
				);

				const res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: fixture.account.username,
						password: DEFAULT_TEST_PASSWORD
					})
				});

				assert.strictEqual(res.status, 200);
				const set_cookie = res.headers.get('set-cookie');
				assert.ok(set_cookie);

				const lower = set_cookie.toLowerCase();
				assert.ok(lower.includes('httponly'), 'Expected HttpOnly');
				assert.ok(lower.includes('samesite=strict'), 'Expected SameSite=Strict');
				assert.ok(lower.includes('secure'), 'Expected Secure');
				assert.ok(lower.includes('path=/'), 'Expected Path=/');
			});
		});

		// --- 3. Session security ---

		describe('session security', () => {
			test('no cookie on protected route returns 401', async () => {
				const fixture = await options.setup_test();
				const res = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport() },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: { host: 'localhost' }
				});
				assert.strictEqual(res.status, 401);
			});

			test('corrupted cookie returns 401', async () => {
				const fixture = await options.setup_test();
				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: { cookie: `${cookie_name}=random_garbage_value` }
				});
				assert.strictEqual(res.status, 401);
			});
		});

		// --- 4. Session revocation ---

		describe('session revocation', () => {
			test('revoke single session by ID invalidates that session', async () => {
				const fixture = await options.setup_test();
				const headers = fixture.create_session_headers();

				// List own sessions to get the session ID
				const find_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_session_find_action_spec,
					params: undefined,
					headers
				});
				assert.ok(find_res.ok, 'account_session_find should succeed');
				assert.ok(find_res.result.sessions.length >= 1);
				const session = find_res.result.sessions[0]!;
				// Byte-shape gate on the session timestamps — see the account-status
				// case for why the output schema alone can't catch the divergence.
				assert_iso8601_seconds(session.created_at, 'session.created_at');
				assert_iso8601_seconds(session.expires_at, 'session.expires_at');
				const session_id = session.id;

				// Revoke that session by ID
				const revoke_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_session_revoke_action_spec,
					params: { session_id },
					headers
				});
				assert.ok(revoke_res.ok, 'account_session_revoke should succeed');
				assert.strictEqual(revoke_res.result.ok, true);
				assert.strictEqual(revoke_res.result.revoked, true);

				// Session should no longer work
				const after = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers
				});
				assert.strictEqual(after.status, 401);
			});

			test('revoke-all invalidates existing session', async () => {
				const fixture = await options.setup_test();
				const headers = fixture.create_session_headers();

				// Verify works
				const before = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers
				});
				assert.strictEqual(before.status, 200);

				// Revoke all sessions
				const revoke_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_session_revoke_all_action_spec,
					params: undefined,
					headers
				});
				assert.ok(revoke_res.ok, 'account_session_revoke_all should succeed');

				// Verify fails after revocation
				const after = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers
				});
				assert.strictEqual(after.status, 401);
			});
		});

		// --- 4b. Password change ---

		describe('password change', () => {
			test('password change invalidates all sessions and allows login with new password', async () => {
				const fixture = await options.setup_test();
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				const password_route = find_auth_route(route_specs, '/password', 'POST');
				assert.ok(
					login_route,
					'Expected POST /login route — ensure create_route_specs includes account routes'
				);
				assert.ok(
					password_route,
					'Expected POST /password route — ensure create_route_specs includes account routes'
				);

				const headers = fixture.create_session_headers({
					'content-type': 'application/json'
				});

				// Change password
				const change_res = await fixture.transport(password_route.path, {
					method: 'POST',
					headers,
					body: JSON.stringify({
						current_password: DEFAULT_TEST_PASSWORD,
						new_password: 'new-password-456'
					})
				});
				assert.strictEqual(change_res.status, 200);
				const change_body = await change_res.json();
				assert.strictEqual(change_body.ok, true);
				assert.ok(
					typeof change_body.sessions_revoked === 'number',
					'Expected sessions_revoked count'
				);
				assert.ok(change_body.sessions_revoked >= 1, 'Expected at least 1 session revoked');

				// Old session should be invalid
				const verify_after = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: fixture.create_session_headers()
				});
				assert.strictEqual(verify_after.status, 401);

				// Login with new password works
				const login_res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: fixture.account.username,
						password: 'new-password-456'
					})
				});
				assert.strictEqual(login_res.status, 200);
				const login_body = await login_res.json();
				assert.strictEqual(login_body.ok, true);
			});

			test('password change with wrong current password returns 401', async () => {
				const fixture = await options.setup_test();
				const password_route = find_auth_route(route_specs, '/password', 'POST');
				assert.ok(
					password_route,
					'Expected POST /password route — ensure create_route_specs includes account routes'
				);

				const res = await fixture.transport(password_route.path, {
					method: 'POST',
					headers: fixture.create_session_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						current_password: 'wrong-password-999',
						new_password: 'new-password-456'
					})
				});
				assert.strictEqual(res.status, 401);
				await error_collector.assert_and_record(route_specs, 'POST', password_route.path, res);

				// Session should still be valid (password didn't change)
				const verify_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: fixture.create_session_headers()
				});
				assert.strictEqual(verify_res.status, 200);
			});
		});

		// --- 5. Origin verification ---

		describe('origin verification', () => {
			// a disallowed `Origin` is `cross_backend/transport_composition.ts`'s to test, an absent
			// one `cross_backend/origin.ts`'s
			test('valid origin is accepted', async () => {
				const fixture = await options.setup_test();
				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: fixture.create_session_headers()
				});
				assert.strictEqual(res.status, 200);
			});
		});

		// --- 6. Bearer auth ---

		describe('bearer auth', () => {
			test('valid bearer token authenticates', async () => {
				const fixture = await options.setup_test();
				// a cookie-free transport: beside the keeper's session cookie the
				// session leg would authenticate first and the bearer go unread
				const res = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport({ origin: null }) },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: fixture.create_bearer_headers(),
					suppress_default_origin: true
				});
				assert.strictEqual(res.status, 200);
			});

			test('invalid bearer token returns 401', async () => {
				const fixture = await options.setup_test();
				const res = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport({ origin: null }) },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					// well-formed, so the refusal is the lookup's, not the shape precheck's
					headers: { authorization: `Bearer ${create_test_raw_api_token('invalid')}` },
					suppress_default_origin: true
				});
				assert.strictEqual(res.status, 401);
			});

			test('bearer token with Origin header is rejected', async () => {
				const fixture = await options.setup_test();
				const bearer_headers = fixture.create_bearer_headers();

				// Without Origin — works
				const ok_res = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport({ origin: null }) },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: bearer_headers,
					suppress_default_origin: true
				});
				assert.strictEqual(ok_res.status, 200);

				// With Origin — bearer silently discarded (browser context), falls through to no auth.
				const res = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport() },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: {
						...bearer_headers,
						origin: TEST_ORIGIN,
						'content-type': 'application/json'
					}
				});
				assert.strictEqual(res.status, 401);
			});
		});

		// --- 7. Token revocation ---

		describe('token revocation', () => {
			test('revoked API token returns 401', async () => {
				const fixture = await options.setup_test();

				// Create a new token via RPC
				const create_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_token_create_action_spec,
					params: {
						name: 'test-revoke',
						scope: { kind: 'full' as const },
						lifetime: { kind: 'eternal' as const }
					},
					headers: fixture.create_session_headers()
				});
				assert.ok(create_res.ok, 'account_token_create should succeed');
				const { token, id } = create_res.result;

				// Verify token works
				const use_res = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport({ origin: null }) },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: { authorization: `Bearer ${token}` },
					suppress_default_origin: true
				});
				assert.strictEqual(use_res.status, 200);

				// Revoke via RPC
				const revoke_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_token_revoke_action_spec,
					params: { token_id: id },
					headers: fixture.create_session_headers()
				});
				assert.ok(revoke_res.ok, 'account_token_revoke should succeed');

				// Token should no longer work
				const after_res = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport({ origin: null }) },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: { authorization: `Bearer ${token}` },
					suppress_default_origin: true
				});
				assert.strictEqual(after_res.status, 401);
			});
		});

		// --- 8. Cross-account isolation ---

		describe('cross-account isolation', () => {
			// admin-specific coverage lives in `describe_standard_admin_integration_tests`,
			// and RPC denial in `describe_rpc_attack_surface_tests`
			//
			// TODO: no route that registers matches, so the test below never runs. A role
			// gate requires `actor: 'required'` (`assert_route_auth_invariants`), and
			// `input` is always a schema, `literal(null)` for no body.
			const admin_route = route_specs.find(
				(s) =>
					(s.auth.roles?.includes('admin') ?? false) &&
					s.auth.actor === 'none' &&
					!s.input &&
					!s.params &&
					!s.query
			);
			// registered only where such a route exists: a plain skip would leave the
			// transcript differential's run partial (its stale-ledger check unjudged),
			// and a gated one would owe every consumer an `expected_skips` entry
			if (admin_route) {
				test('non-admin cannot access admin routes', async () => {
					const fixture = await options.setup_test();

					// Probe with a freshly-created account — it holds no admin role
					// (the keeper fixture behind `create_session_headers` does, so it
					// would pass the gate).
					const non_admin = await fixture.create_account({ username: 'non_admin_admin_probe' });
					const res = await fixture.transport(admin_route.path, {
						method: admin_route.method,
						headers: { cookie: `${cookie_name}=${non_admin.session_cookie}` }
					});
					assert.strictEqual(res.status, 403);
					await error_collector.assert_and_record(
						route_specs,
						admin_route.method,
						admin_route.path,
						res
					);
					const body = await res.json();
					assert.strictEqual(body.error, 'insufficient_permissions');
				});
			}

			test("user A cannot revoke user B's sessions", async () => {
				const fixture = await options.setup_test();

				// Create a second account
				const user_b = await fixture.create_account({ username: 'user_b' });

				// User A revokes all their own sessions
				const revoke_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_session_revoke_all_action_spec,
					params: undefined,
					headers: fixture.create_session_headers()
				});
				assert.ok(revoke_res.ok, 'account_session_revoke_all should succeed');

				// User B's session should still work
				const verify_b = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: { cookie: `${cookie_name}=${user_b.session_cookie}` }
				});
				assert.strictEqual(verify_b.status, 200);
			});

			test("user A cannot revoke user B's session by ID", async () => {
				const fixture = await options.setup_test();

				const user_b = await fixture.create_account({ username: 'user_b' });
				const user_b_headers = { cookie: `${cookie_name}=${user_b.session_cookie}` };

				// Get user B's session ID by listing as user B
				const find_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_session_find_action_spec,
					params: undefined,
					headers: user_b_headers
				});
				assert.ok(find_res.ok, 'account_session_find should succeed');
				assert.ok(find_res.result.sessions.length >= 1);
				const session_id_b = find_res.result.sessions[0]!.id;

				// User A tries to revoke user B's session by ID
				const revoke_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_session_revoke_action_spec,
					params: { session_id: session_id_b },
					headers: fixture.create_session_headers()
				});
				assert.ok(revoke_res.ok, 'account_session_revoke should succeed');
				assert.strictEqual(
					revoke_res.result.revoked,
					false,
					'Should not revoke another account session'
				);

				// User B's session should still work
				const verify_b = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: user_b_headers
				});
				assert.strictEqual(verify_b.status, 200);
			});

			test("user A cannot revoke user B's token by ID", async () => {
				const fixture = await options.setup_test();

				const user_b = await fixture.create_account({ username: 'user_b' });
				const user_b_headers = { cookie: `${cookie_name}=${user_b.session_cookie}` };

				// Get user B's token ID by listing as user B
				const find_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_token_find_action_spec,
					params: undefined,
					headers: user_b_headers
				});
				assert.ok(find_res.ok, 'account_token_find should succeed');
				assert.ok(find_res.result.tokens.length >= 1);
				const token_id_b = find_res.result.tokens[0]!.id;

				// User A tries to revoke user B's token by ID
				const revoke_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_token_revoke_action_spec,
					params: { token_id: token_id_b },
					headers: fixture.create_session_headers()
				});
				assert.ok(revoke_res.ok, 'account_token_revoke should succeed');
				assert.strictEqual(
					revoke_res.result.revoked,
					false,
					'Should not revoke another account token'
				);

				// User B's bearer token should still work
				const verify_b = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport({ origin: null }) },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: { authorization: `Bearer ${user_b.api_token}` },
					suppress_default_origin: true
				});
				assert.strictEqual(verify_b.status, 200);
			});

			test("user A's session list does not include user B's sessions", async () => {
				const fixture = await options.setup_test();

				const user_b = await fixture.create_account({ username: 'user_b' });

				// User A lists sessions
				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_session_find_action_spec,
					params: undefined,
					headers: fixture.create_session_headers()
				});
				assert.ok(res.ok, 'account_session_find should succeed');

				// Sessions should only belong to user A's account
				for (const session of res.result.sessions) {
					assert.strictEqual(
						session.account_id,
						fixture.account.id,
						`Session ${session.id} should belong to user A, not user B (${user_b.account.id})`
					);
				}
			});

			test("user A's token list does not include user B's tokens", async () => {
				const fixture = await options.setup_test();

				const user_b = await fixture.create_account({ username: 'user_b' });

				// User A lists tokens
				const res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_token_find_action_spec,
					params: undefined,
					headers: fixture.create_session_headers()
				});
				assert.ok(res.ok, 'account_token_find should succeed');

				// Tokens should only belong to user A's account
				for (const token of res.result.tokens) {
					assert.strictEqual(
						token.account_id,
						fixture.account.id,
						`Token ${token.id} should belong to user A, not user B (${user_b.account.id})`
					);
				}
			});
		});

		// --- 9. Response body validation ---

		describe('response body validation', () => {
			// RPC outputs are checked by `describe_rpc_round_trip_tests`

			test('POST /login 401 response matches declared error schema', async () => {
				const fixture = await options.setup_test();
				const login_route = find_auth_route(route_specs, '/login', 'POST');
				assert.ok(
					login_route,
					'Expected POST /login route — ensure create_route_specs includes account routes'
				);

				const res = await fixture.transport(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: 'nonexistent_user_xyz',
						password: 'any-password'
					})
				});
				assert.strictEqual(res.status, 401);
				await error_collector.assert_and_record(route_specs, 'POST', login_route.path, res);
			});

			test('POST /logout 200 response matches output schema', async () => {
				const fixture = await options.setup_test();
				const logout_route = find_auth_route(route_specs, '/logout', 'POST');
				assert.ok(
					logout_route,
					'Expected POST /logout route — ensure create_route_specs includes account routes'
				);

				const res = await fixture.transport(logout_route.path, {
					method: 'POST',
					headers: fixture.create_session_headers({ 'content-type': 'application/json' }),
					body: JSON.stringify({})
				});
				assert.strictEqual(res.status, 200);
				await assert_response_matches_spec(
					route_specs,
					'POST',
					logout_route.path,
					res,
					options.surface_source.route_error_maps
				);
			});

			test('POST /logout 401 response matches declared error schema', async () => {
				const fixture = await options.setup_test();
				const logout_route = find_auth_route(route_specs, '/logout', 'POST');
				assert.ok(
					logout_route,
					'Expected POST /logout route — ensure create_route_specs includes account routes'
				);

				const res = await fixture.fresh_transport()(logout_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({})
				});
				assert.strictEqual(res.status, 401);
				await error_collector.assert_and_record(route_specs, 'POST', logout_route.path, res);
			});
		});

		// rate limits are covered by `describe_rate_limiting_tests`

		// --- 10c2. Error coverage: unauthenticated access to auth-required routes ---

		describe('error coverage breadth', () => {
			test('exercises 401 on multiple auth-required routes for error coverage', async () => {
				const fixture = await options.setup_test();
				// Hit several auth-required RPC methods without credentials. A
				// refusal on the RPC endpoint is a JSON-RPC envelope, not a declared
				// REST error, so these assert the 401 without recording it; the
				// logout probe below is the REST one that counts. The dispatcher runs
				// auth before params validation, so any well-formed param body works
				// — we just need each call to be type-correct wrt its spec.
				const unauthed = fixture.fresh_transport();
				const session_find = await rpc_call_for_spec({
					app: { request: unauthed },
					path: rpc_path,
					spec: account_session_find_action_spec,
					params: undefined,
					headers: { host: 'localhost' }
				});
				assert.strictEqual(session_find.status, 401);

				const session_revoke_all = await rpc_call_for_spec({
					app: { request: unauthed },
					path: rpc_path,
					spec: account_session_revoke_all_action_spec,
					params: undefined,
					headers: { host: 'localhost' }
				});
				assert.strictEqual(session_revoke_all.status, 401);

				const token_find = await rpc_call_for_spec({
					app: { request: unauthed },
					path: rpc_path,
					spec: account_token_find_action_spec,
					params: undefined,
					headers: { host: 'localhost' }
				});
				assert.strictEqual(token_find.status, 401);

				const token_create = await rpc_call_for_spec({
					app: { request: unauthed },
					path: rpc_path,
					spec: account_token_create_action_spec,
					params: {
						name: 'unauth-probe',
						scope: { kind: 'full' as const },
						lifetime: { kind: 'eternal' as const }
					},
					headers: { host: 'localhost' }
				});
				assert.strictEqual(token_create.status, 401);

				const verify = await rpc_call_for_spec({
					app: { request: unauthed },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: { host: 'localhost' }
				});
				assert.strictEqual(verify.status, 401);
				// Also exercise POST /logout without auth (still REST)
				const logout_route = find_auth_route(route_specs, '/logout', 'POST');
				if (logout_route) {
					const res = await unauthed(logout_route.path, {
						method: 'POST',
						headers: { host: 'localhost', 'content-type': 'application/json' },
						body: JSON.stringify({})
					});
					assert.strictEqual(res.status, 401, 'POST /logout without auth should return 401');
					await error_collector.assert_and_record(route_specs, 'POST', logout_route.path, res);
				}
			});
		});

		// --- 10c. Error response information leakage ---

		describe('error response information leakage', () => {
			test('401 responses contain no leaky fields', async () => {
				const fixture = await options.setup_test();
				const res = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport() },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: { host: 'localhost' }
				});
				assert.strictEqual(res.status, 401);
				assert.ok(!res.ok);
				assert_no_error_info_leakage(
					res.error,
					`RPC ${account_verify_action_spec.method} 401 error envelope`
				);
			});
		});

		// --- 12. Bearer token browser context on mutation routes ---

		describe('bearer token browser context silently discarded on mutations', () => {
			test('bearer token with Origin header discarded on POST logout', async () => {
				const fixture = await options.setup_test();
				const logout_route = find_auth_route(route_specs, '/logout', 'POST');
				assert.ok(
					logout_route,
					'Expected POST /logout route — ensure create_route_specs includes account routes'
				);

				const bearer_headers = fixture.create_bearer_headers({
					'content-type': 'application/json'
				});
				const res = await fixture.fresh_transport()(logout_route.path, {
					method: 'POST',
					headers: {
						...bearer_headers,
						origin: TEST_ORIGIN,
						'content-type': 'application/json'
					}
				});
				assert.strictEqual(
					res.status,
					401,
					'Bearer with Origin should be discarded → unauthenticated'
				);
				await error_collector.assert_and_record(route_specs, 'POST', logout_route.path, res);
			});

			test('bearer token with Referer header discarded on POST password', async () => {
				const fixture = await options.setup_test();
				const password_route = find_auth_route(route_specs, '/password', 'POST');
				assert.ok(
					password_route,
					'Expected POST /password route — ensure create_route_specs includes account routes'
				);

				const bearer_headers = fixture.create_bearer_headers({
					'content-type': 'application/json'
				});
				// no `Origin`: cross-process the transport's default one would discard
				// the bearer on its own, leaving the `Referer` untested
				const res = await fixture.fresh_transport({ origin: null })(password_route.path, {
					method: 'POST',
					headers: { ...bearer_headers, referer: `${TEST_ORIGIN}/admin` }
				});
				assert.strictEqual(
					res.status,
					401,
					'Bearer with Referer should be discarded → unauthenticated'
				);
				await error_collector.assert_and_record(route_specs, 'POST', password_route.path, res);
			});
		});

		// --- 12b. Content type: every JSON POST route refuses an untyped body ---

		describe('JSON routes refuse an untyped POST', () => {
			test('each scoped JSON POST route answers an untyped POST with 415', async () => {
				const fixture = await options.setup_test();
				const json_post_routes = route_specs.filter(
					(s) => s.method === 'POST' && !s.raw_body && is_suite_auth_route(s)
				);
				assert.ok(json_post_routes.length > 0, 'Expected JSON POST routes');
				for (const route of json_post_routes) {
					// a byte body, so `fetch` adds no `Content-Type` of its own
					const res = await fixture.fresh_transport()(route.path, {
						method: 'POST',
						body: new TextEncoder().encode('{}')
					});
					assert.strictEqual(res.status, 415, `untyped POST ${route.path}`);
					await error_collector.assert_and_record(route_specs, 'POST', route.path, res);
				}
			});
		});

		// --- 13. Password change revokes API tokens ---

		describe('password change revokes API tokens', () => {
			test('API tokens are invalidated after password change', async () => {
				const fixture = await options.setup_test();
				const password_route = find_auth_route(route_specs, '/password', 'POST');
				assert.ok(password_route, 'Expected POST /password route');

				// Create an API token via RPC
				const create_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: account_token_create_action_spec,
					params: {
						name: 'test-token',
						scope: { kind: 'full' as const },
						lifetime: { kind: 'eternal' as const }
					},
					headers: fixture.create_session_headers()
				});
				assert.ok(create_res.ok, 'account_token_create should succeed');
				const { token: raw_token } = create_res.result;
				assert.ok(raw_token, 'Expected raw token in create response');

				// Verify bearer token works — cookie-free, so the bearer is what authenticates
				const verify_before = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport({ origin: null }) },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: { authorization: `Bearer ${raw_token}` },
					suppress_default_origin: true
				});
				assert.strictEqual(
					verify_before.status,
					200,
					'Bearer token should work before password change'
				);

				// Change password (still REST)
				const change_res = await fixture.transport(password_route.path, {
					method: 'POST',
					headers: fixture.create_session_headers({ 'content-type': 'application/json' }),
					body: JSON.stringify({
						current_password: DEFAULT_TEST_PASSWORD,
						new_password: 'new-password-456'
					})
				});
				assert.strictEqual(change_res.status, 200);
				const change_body = await change_res.json();
				assert.ok(typeof change_body.tokens_revoked === 'number', 'Expected tokens_revoked count');
				assert.ok(change_body.tokens_revoked >= 1, 'Expected at least 1 token revoked');

				// Bearer token should now be invalid — cookie-free, so the 401 is the
				// bearer's and not the keeper's revoked session's
				const verify_after = await rpc_call_for_spec({
					app: { request: fixture.fresh_transport({ origin: null }) },
					path: rpc_path,
					spec: account_verify_action_spec,
					params: undefined,
					headers: { authorization: `Bearer ${raw_token}` },
					suppress_default_origin: true
				});
				assert.strictEqual(
					verify_after.status,
					401,
					'Bearer token should be rejected after password change'
				);
			});
		});

		const signup_route = route_specs.find(
			(s) => s.method === 'POST' && s.path.endsWith('/signup') && is_public_auth(s.auth)
		);
		const invite_create_wired =
			find_rpc_action(rpc_endpoints_for_setup, invite_create_action_spec.method) !== undefined;
		const signup_invite_skip_reason = !signup_route
			? 'no public `POST .../signup` route on the surface (signup is optional)'
			: `no \`${invite_create_action_spec.method}\` RPC action wired, so invites can't be created`;

		// --- 14. Signup invite edge cases ---

		describe('signup invite edge cases', () => {
			test('signup with non-matching email cannot claim another email invite', async (ctx) => {
				if (!signup_route || !invite_create_wired) {
					ctx.skip(signup_invite_skip_reason);
					return;
				}
				const fixture = await options.setup_test();

				// Create invite for alice@example.com via RPC
				const invite_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: invite_create_action_spec,
					params: { email: 'alice@example.com' },
					headers: fixture.create_session_headers()
				});
				assert.ok(
					invite_res.ok,
					`invite_create failed: ${invite_res.ok ? '' : JSON.stringify(invite_res.error)}`
				);

				// Try to sign up with a different email — should fail (no matching invite)
				const signup_res = await fixture.transport(signup_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: 'eve_attacker',
						password: 'test-password-123456',
						email: 'eve@attacker.com'
					})
				});
				assert.strictEqual(
					signup_res.status,
					403,
					'Signup with non-matching email should be rejected'
				);
				await error_collector.assert_and_record(route_specs, 'POST', signup_route.path, signup_res);
				const body = await signup_res.json();
				assert.strictEqual(body.error, 'no_matching_invite');
			});
		});

		// --- 15. Signup response body identity ---

		describe('signup response body identity', () => {
			test('no-invite and conflict failure responses are structurally identical', async (ctx) => {
				if (!signup_route || !invite_create_wired) {
					ctx.skip(signup_invite_skip_reason);
					return;
				}
				const fixture = await options.setup_test();

				const admin_headers = fixture.create_session_headers();

				const existing_user = await fixture.create_account({ username: 'existing_user' });

				// Create an invite for a specific test email via RPC
				const test_email = 'signup-test@example.com';
				const invite_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: invite_create_action_spec,
					params: { email: test_email },
					headers: admin_headers
				});
				assert.ok(
					invite_res.ok,
					`invite_create failed: ${invite_res.ok ? '' : JSON.stringify(invite_res.error)}`
				);

				// Attempt 1: signup with a non-matching email (no invite match) → 403
				const no_match_res = await fixture.transport(signup_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: 'nomatch_user',
						password: 'test-password-123456',
						email: 'wrong-email@example.com'
					})
				});
				assert.strictEqual(no_match_res.status, 403, 'Expected 403 for non-matching invite');
				await error_collector.assert_and_record(
					route_specs,
					'POST',
					signup_route.path,
					no_match_res
				);
				const no_match_body = await no_match_res.json();

				// Create invite for a different email via RPC
				const conflict_email = 'conflict-test@example.com';
				const invite2_res = await rpc_call_for_spec({
					app: { request: fixture.transport },
					path: rpc_path,
					spec: invite_create_action_spec,
					params: { email: conflict_email },
					headers: admin_headers
				});
				assert.ok(
					invite2_res.ok,
					`invite2_create failed: ${invite2_res.ok ? '' : JSON.stringify(invite2_res.error)}`
				);

				// Attempt 2: signup with the invited email but a colliding username → 409
				const conflict_res = await fixture.transport(signup_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: existing_user.account.username,
						password: 'test-password-123456',
						email: conflict_email
					})
				});
				assert.strictEqual(conflict_res.status, 409, 'Expected 409 for username conflict');
				await error_collector.assert_and_record(
					route_specs,
					'POST',
					signup_route.path,
					conflict_res
				);
				const conflict_body = await conflict_res.json();

				// Assert both failure responses have identical Object.keys()
				const no_match_keys = Object.keys(no_match_body).sort();
				const conflict_keys = Object.keys(conflict_body).sort();
				assert.deepStrictEqual(
					no_match_keys,
					conflict_keys,
					'Response keys must be identical — no extra fields should reveal ' +
						'whether the failure was "no invite" vs "conflict"'
				);

				// Assert both use documented generic error codes with no field-level detail
				assert.strictEqual(
					no_match_body.error,
					'no_matching_invite',
					'Expected generic no_matching_invite error code'
				);
				assert.strictEqual(
					conflict_body.error,
					'signup_conflict',
					'Expected generic signup_conflict error code'
				);
			});
		});
	});
};
