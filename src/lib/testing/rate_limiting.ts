import './assert_dev_env.ts';

/**
 * Rate limiting test suite for a consumer's login route.
 *
 * Each test builds its own `TestApp` with one login limiter on, since a single
 * fixture can't carry a different limiter per test. So the suite takes the app's
 * factories rather than a `setup_test`, and ignores that field and the others it
 * doesn't declare when spread from `default_in_process_suite_options`.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';

import type { AppServerContext } from '../server/app_server_context.ts';
import type { RouteSpec } from '../http/route_spec.ts';
import { RateLimiter } from '../rate_limiter.ts';
import { REST_INVALID_CREDENTIALS, REST_RATE_LIMIT_EXCEEDED } from '../http/error_schemas.ts';
import { create_test_app, type SuiteAppOptions } from './test_app.ts';
import { create_test_request_headers } from './test_origin.ts';
import {
	create_default_db_factory,
	auth_integration_truncate_tables,
	type DbFactory
} from './db.ts';
import { create_describe_db } from './describe_db.ts';
import { find_auth_route, assert_rate_limit_retry_after_header } from './integration_helpers.ts';
import type { RpcEndpointsSuiteOption } from './rpc_helpers.ts';
import { init_test_auth_schema } from './app_server.ts';

export interface RateLimitingTestOptions {
	session_cookie_name: string;
	/** Route spec factory — same one used in production. */
	create_route_specs: (ctx: AppServerContext) => Array<RouteSpec>;
	/** Overrides for `AppServerOptions`. The tests set the three login limiters themselves. */
	app_options?: SuiteAppOptions;
	/**
	 * Database factories to run tests against.
	 *
	 * @default [create_default_db_factory(init_test_auth_schema)]
	 */
	db_factories?: Array<DbFactory>;
	/**
	 * Attempts each test's limiter allows a minute.
	 *
	 * @default 2
	 */
	max_attempts?: number;
	/**
	 * RPC endpoints to mount on the test app. The tests call only the REST login route, so
	 * none is needed.
	 */
	rpc_endpoints?: RpcEndpointsSuiteOption;
}

/**
 * Assert a login under the limit answered the credential refusal, not a 429
 * and not anything else — a crash or a validation error would otherwise pass
 * as "not rate limited".
 */
const assert_login_refused = async (res: Response, label: string): Promise<void> => {
	const body: unknown = await res.json().catch(() => undefined);
	assert.strictEqual(
		res.status,
		REST_INVALID_CREDENTIALS.status,
		`${label}: expected the ${REST_INVALID_CREDENTIALS.status} credential refusal, got ` +
			`${res.status} ${JSON.stringify(body)}`
	);
	parse_or_throw(REST_INVALID_CREDENTIALS.schema, body);
};

/**
 * Register the login rate limiting tests:
 *
 * 1. IP rate limiting on login — fires `max_attempts + 1` login requests,
 *    verifies the last returns 429 with a valid `REST_RATE_LIMIT_EXCEEDED` body
 *    and that another client IP (by `X-Forwarded-For` through the test app's
 *    trusted loopback proxy, unless `app_options.proxy` replaces it) still
 *    gets the credential refusal.
 * 2. Per-account rate limiting on login — fires `max_attempts + 1` login
 *    requests with the same username, verifies the last returns 429 and that
 *    a different username still gets the credential refusal.
 * 3. Per-account success rate limiting on login — wrong passwords leave the
 *    success bucket alone; `max_attempts` correct logins then fill it, and
 *    the next login, a correct or a wrong password, answers the 429 with
 *    `Retry-After`.
 *
 * The account routes must be given the context's `login_ip_rate_limiter`,
 * `login_account_rate_limiter` and `login_success_rate_limiter`.
 *
 * A wrong password under the limit must answer the 401
 * `REST_INVALID_CREDENTIALS` refusal, and a correct one a 200, so a crash can't
 * pass as "not limited".
 */
export const describe_rate_limiting_tests = (options: RateLimitingTestOptions): void => {
	// no bearer group: that path has no limiter (`auth/bearer_auth.ts`)
	const max_attempts = options.max_attempts ?? 2;
	const factories = options.db_factories ?? [create_default_db_factory(init_test_auth_schema)];
	const describe_db = create_describe_db(factories, auth_integration_truncate_tables);

	const create_test_rate_limiter = (): RateLimiter =>
		new RateLimiter({ max_attempts, window_ms: 60_000, cleanup_interval_ms: 0 });

	describe_db('rate_limiting', (get_db) => {
		// --- 1. IP rate limiting on login ---

		describe('IP rate limiting on login', () => {
			test(`login is blocked after ${max_attempts} failed attempts`, async () => {
				const login_ip_rate_limiter = create_test_rate_limiter();
				try {
					const test_app = await create_test_app({
						session_cookie_name: options.session_cookie_name,
						create_route_specs: options.create_route_specs,
						db: get_db(),
						rpc_endpoints: options.rpc_endpoints,
						app_options: {
							...options.app_options,
							login_ip_rate_limiter,
							login_account_rate_limiter: null,
							login_success_rate_limiter: null
						}
					});
					const login_route = find_auth_route(test_app.route_specs, '/login', 'POST');
					assert.ok(
						login_route,
						'Expected POST /login route — ensure create_route_specs includes account routes'
					);

					// Fire max_attempts failed login requests (sequential — must exhaust the window)

					for (let i = 0; i < max_attempts; i++) {
						const res = await test_app.app.request(login_route.path, {
							method: 'POST',
							headers: create_test_request_headers({
								'content-type': 'application/json'
							}),
							body: JSON.stringify({ username: 'nonexistent', password: 'wrong' })
						});
						await assert_login_refused(res, `request ${i + 1}/${max_attempts}`);
					}

					// The next request should be rate limited
					const blocked_res = await test_app.app.request(login_route.path, {
						method: 'POST',
						headers: create_test_request_headers({
							'content-type': 'application/json'
						}),
						body: JSON.stringify({ username: 'nonexistent', password: 'wrong' })
					});
					assert.strictEqual(blocked_res.status, 429);
					const body = await blocked_res.json();
					parse_or_throw(REST_RATE_LIMIT_EXCEEDED.schema, body);
					assert.ok(
						typeof body.retry_after === 'number' && body.retry_after > 0,
						'Expected positive retry_after'
					);
					assert_rate_limit_retry_after_header(blocked_res, body);

					// Another client IP, through the test app's trusted loopback proxy,
					// has a window of its own. Skipped when the consumer replaces the
					// proxy, which may not trust the loopback hop.
					if (options.app_options?.proxy === undefined) {
						const other_ip_res = await test_app.app.request(login_route.path, {
							method: 'POST',
							headers: create_test_request_headers({
								'content-type': 'application/json',
								'x-forwarded-for': '203.0.113.7'
							}),
							body: JSON.stringify({ username: 'nonexistent', password: 'wrong' })
						});
						await assert_login_refused(other_ip_res, 'a different client IP');
					}
				} finally {
					login_ip_rate_limiter.dispose();
				}
			});
		});

		// --- 2. Per-account rate limiting on login ---

		describe('per-account rate limiting on login', () => {
			test(`login is blocked after ${
				max_attempts
			} failed attempts for the same username`, async () => {
				const login_account_rate_limiter = create_test_rate_limiter();
				try {
					const test_app = await create_test_app({
						session_cookie_name: options.session_cookie_name,
						create_route_specs: options.create_route_specs,
						db: get_db(),
						rpc_endpoints: options.rpc_endpoints,
						app_options: {
							...options.app_options,
							login_ip_rate_limiter: null,
							login_account_rate_limiter,
							login_success_rate_limiter: null
						}
					});
					const login_route = find_auth_route(test_app.route_specs, '/login', 'POST');
					assert.ok(
						login_route,
						'Expected POST /login route — ensure create_route_specs includes account routes'
					);

					const target_username = 'rate_limit_target';

					// Fire max_attempts failed login requests for the same username

					for (let i = 0; i < max_attempts; i++) {
						const res = await test_app.app.request(login_route.path, {
							method: 'POST',
							headers: create_test_request_headers({
								'content-type': 'application/json'
							}),
							body: JSON.stringify({ username: target_username, password: 'wrong' })
						});
						await assert_login_refused(res, `request ${i + 1}/${max_attempts}`);
					}

					// The next request for the same username should be rate limited
					const blocked_res = await test_app.app.request(login_route.path, {
						method: 'POST',
						headers: create_test_request_headers({
							'content-type': 'application/json'
						}),
						body: JSON.stringify({ username: target_username, password: 'wrong' })
					});
					assert.strictEqual(blocked_res.status, 429);
					const body = await blocked_res.json();
					parse_or_throw(REST_RATE_LIMIT_EXCEEDED.schema, body);
					assert.ok(
						typeof body.retry_after === 'number' && body.retry_after > 0,
						'Expected positive retry_after'
					);
					assert_rate_limit_retry_after_header(blocked_res, body);

					// A different username should NOT be rate limited
					const other_res = await test_app.app.request(login_route.path, {
						method: 'POST',
						headers: create_test_request_headers({
							'content-type': 'application/json'
						}),
						body: JSON.stringify({ username: 'different_user', password: 'wrong' })
					});
					await assert_login_refused(other_res, 'a different username');
				} finally {
					login_account_rate_limiter.dispose();
				}
			});
		});

		// --- 3. Per-account success rate limiting on login ---

		describe('per-account success rate limiting on login', () => {
			test(`login is blocked after ${max_attempts} successful logins to one account`, async () => {
				const login_success_rate_limiter = create_test_rate_limiter();
				try {
					const test_app = await create_test_app({
						session_cookie_name: options.session_cookie_name,
						create_route_specs: options.create_route_specs,
						db: get_db(),
						rpc_endpoints: options.rpc_endpoints,
						app_options: {
							...options.app_options,
							login_ip_rate_limiter: null,
							login_account_rate_limiter: null,
							login_success_rate_limiter
						}
					});
					const login_route = find_auth_route(test_app.route_specs, '/login', 'POST');
					assert.ok(
						login_route,
						'Expected POST /login route — ensure create_route_specs includes account routes'
					);
					const username = 'success_limit_target';
					const password = 'success-limit-password';
					await test_app.create_account({ username, password_value: password });
					const login = (pw: string): Promise<Response> =>
						Promise.resolve(
							test_app.app.request(login_route.path, {
								method: 'POST',
								headers: create_test_request_headers({
									'content-type': 'application/json'
								}),
								body: JSON.stringify({ username, password: pw })
							})
						);

					// wrong passwords never charge the success bucket
					for (let i = 0; i < max_attempts + 1; i++) {
						await assert_login_refused(await login('wrong'), `wrong password ${i + 1}`);
					}
					for (let i = 0; i < max_attempts; i++) {
						const res = await login(password);
						assert.strictEqual(
							res.status,
							200,
							`success ${i + 1}/${max_attempts} — ensure the account routes pass ` +
								'`ctx.login_success_rate_limiter`'
						);
					}

					for (const [label, pw] of [
						['a correct password', password],
						['a wrong password', 'wrong']
					] as const) {
						const blocked_res = await login(pw);
						assert.strictEqual(blocked_res.status, 429, `${label} at a full success bucket`);
						const body = await blocked_res.json();
						parse_or_throw(REST_RATE_LIMIT_EXCEEDED.schema, body);
						assert.ok(
							typeof body.retry_after === 'number' && body.retry_after > 0,
							'Expected positive retry_after'
						);
						assert_rate_limit_retry_after_header(blocked_res, body);
					}
				} finally {
					login_success_rate_limiter.dispose();
				}
			});
		});
	});
};
