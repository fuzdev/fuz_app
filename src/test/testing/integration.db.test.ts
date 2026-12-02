/**
 * Tests for integration test infrastructure.
 *
 * Uses fuz_app's own routes to exercise `create_test_app`,
 * `assert_response_matches_spec`, and `describe_standard_integration_tests`.
 *
 * @module
 */

import { test, assert, describe, beforeAll, beforeEach, afterAll } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { SESSION_COOKIE_NAME } from '#lib/auth/session_cookie.ts';
import { create_health_route_spec } from '#lib/http/common_routes.ts';
import { create_account_route_specs } from '#lib/auth/account_routes.ts';
import { create_account_actions } from '#lib/auth/account_actions.ts';
import { account_verify_action_spec } from '#lib/auth/account_action_specs.ts';
import { define_route, prefix_route_specs, type RouteSpec } from '#lib/http/route_spec.ts';
import { route_raw } from '#lib/http/route_result.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { RpcEndpointSpec } from '#lib/http/surface.ts';
import { create_test_app } from '#lib/testing/test_app.ts';
import { create_test_request_headers } from '#lib/testing/test_origin.ts';
import { create_rate_limiter } from '#lib/rate_limiter.ts';
import {
	find_route_spec,
	find_auth_route,
	assert_response_matches_spec
} from '#lib/testing/integration_helpers.ts';
import { rpc_call, rpc_call_non_browser } from '#lib/testing/rpc_helpers.ts';

/** Duck-type of `Hono.request`; matches `RpcCallArgs.app`. */
interface TestApp {
	request: (input: string, init: RequestInit) => Promise<Response> | Response;
}
import { describe_standard_integration_tests } from '#lib/testing/integration.ts';
import { describe_middleware_gate_tests } from '#lib/testing/middleware_gate_probes.ts';
import { auth_integration_truncate_tables } from '#lib/testing/db.ts';
import { default_in_process_suite_options } from '#lib/testing/cross_backend/in_process_setup.ts';

import { default_db_factory } from '../db_fixture.ts';

const RPC_PATH = '/api/rpc';
const rpc_log = new Logger('integration-tests-rpc', { level: 'off' });

/** Route factory using fuz_app's own account routes. */
const test_route_factory = (ctx: AppServerContext): Array<RouteSpec> => [
	create_health_route_spec(),
	...prefix_route_specs(
		'/api/account',
		create_account_route_specs(ctx.deps, {
			session_cookie_name: SESSION_COOKIE_NAME,
			login_ip_rate_limiter: ctx.login_ip_rate_limiter,
			login_account_rate_limiter: ctx.login_account_rate_limiter,
			login_success_rate_limiter: ctx.login_success_rate_limiter,
			login_fail_floor_ms: 0
		})
	)
];

/** RPC endpoint factory — ctx-bound so the actions' bound `audit` emitter matches each test's real backend. */
const test_rpc_endpoints = (ctx: AppServerContext): Array<RpcEndpointSpec> => [
	{
		path: RPC_PATH,
		actions: create_account_actions({
			log: rpc_log,
			audit: ctx.deps.audit,
			connection_closer: ctx.deps.connection_closer
		})
	}
];

/** Hit `account_verify` via RPC and return the HTTP status. */
const rpc_verify_status = async (
	app: TestApp,
	headers: Record<string, string>
): Promise<number> => {
	const res = await rpc_call({
		app,
		path: RPC_PATH,
		method: account_verify_action_spec.method,
		headers
	});
	return res.status;
};

/**
 * Hit `account_verify` via RPC without the default `origin` header so bearer
 * auth is not discarded as browser context.
 */
const rpc_verify_status_no_origin = async (
	app: TestApp,
	headers: Record<string, string>
): Promise<number> => {
	const res = await rpc_call_non_browser({
		app,
		path: RPC_PATH,
		method: account_verify_action_spec.method,
		headers
	});
	return res.status;
};

// --- Run the standard integration test suite ---

describe_standard_integration_tests({
	...default_in_process_suite_options({
		session_cookie_name: SESSION_COOKIE_NAME,
		create_route_specs: test_route_factory,
		rpc_endpoints: test_rpc_endpoints
	}),
	// exactly what the suite leaves uncovered on these routes, so a dropped
	// record or one covered code swapped for another fails; a code the suite
	// comes to cover leaves this list, and a newly declared one is driven
	check_uncovered_errors: (uncovered) => {
		assert.deepStrictEqual(
			uncovered.map(({ method, path, status, code }) => `${method} ${path} ${status} ${code}`),
			[
				'POST /api/account/login 400 invalid_request_body',
				'POST /api/account/login 400 invalid_json_body',
				'POST /api/account/login 429 rate_limit_exceeded',
				'POST /api/account/logout 403 credential_type_required',
				'POST /api/account/password 400 invalid_request_body',
				'POST /api/account/password 400 invalid_json_body',
				'POST /api/account/password 403 credential_type_required',
				'POST /api/account/password 429 rate_limit_exceeded'
			]
		);
	}
});

// --- Run the middleware-gate probes over the same routes ---

describe_middleware_gate_tests(
	default_in_process_suite_options({
		session_cookie_name: SESSION_COOKIE_NAME,
		create_route_specs: test_route_factory,
		rpc_endpoints: test_rpc_endpoints
	})
);

// --- Standalone tests for the helpers ---

describe('create_test_app', () => {
	let db: Awaited<ReturnType<typeof default_db_factory.create>>;

	beforeAll(async () => {
		db = await default_db_factory.create();
	});

	beforeEach(async () => {
		for (const table of auth_integration_truncate_tables) {
			await db.query(`TRUNCATE ${table} CASCADE`);
		}
	});

	afterAll(async () => {
		await default_db_factory.close(db);
	});

	test('health route returns 200', async () => {
		const test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: test_route_factory,
			db
		});

		const res = await test_app.app.request('/health');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.status, 'ok');
	});

	test('create_session_headers produces working auth headers', async () => {
		const test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: test_route_factory,
			db,
			rpc_endpoints: test_rpc_endpoints
		});

		assert.strictEqual(
			await rpc_verify_status(test_app.app, test_app.create_session_headers()),
			200
		);
	});

	test('create_bearer_headers produces working auth headers', async () => {
		const test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: test_route_factory,
			db,
			rpc_endpoints: test_rpc_endpoints
		});

		assert.strictEqual(
			await rpc_verify_status_no_origin(test_app.app, test_app.create_bearer_headers()),
			200
		);
	});

	test('create_account returns working credentials', async () => {
		const test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: test_route_factory,
			db,
			rpc_endpoints: test_rpc_endpoints
		});

		const account = await test_app.create_account({ username: 'new_user' });
		assert.strictEqual(account.account.username, 'new_user');
		assert.ok(account.session_cookie.length > 0);
		assert.ok(account.api_token.length > 0);

		// Session cookie works
		assert.strictEqual(
			await rpc_verify_status(test_app.app, {
				cookie: `__Host-fuz_session=${account.session_cookie}`
			}),
			200
		);

		// Bearer token works
		assert.strictEqual(
			await rpc_verify_status_no_origin(test_app.app, {
				authorization: `Bearer ${account.api_token}`
			}),
			200
		);
	});

	test('route_specs include consumer and factory-managed routes', async () => {
		const test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: test_route_factory,
			db,
			rpc_endpoints: test_rpc_endpoints
		});

		assert.ok(test_app.route_specs.length > 0);
		// health + account REST (status/login/logout/password) + 2 RPC (GET + POST) +
		// factory-managed routes (surface + server status etc.) = plenty
		assert.ok(test_app.route_specs.length >= 7);
	});

	// the retired nginx `auth_request` shim: unrouted, as on the Rust spine,
	// whatever credential the request carries
	test('GET /api/account/verify is unrouted → 404, as an unknown account path is', async () => {
		const test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: test_route_factory,
			db
		});
		const unknown = await test_app.app.request('/api/account/no-such-route', {
			method: 'GET',
			headers: create_test_request_headers()
		});
		assert.strictEqual(unknown.status, 404);
		const unknown_body = await unknown.text();
		for (const headers of [create_test_request_headers(), test_app.create_session_headers()]) {
			const res = await test_app.app.request('/api/account/verify', { method: 'GET', headers });
			assert.strictEqual(res.status, 404);
			assert.strictEqual(res.headers.get('content-type'), unknown.headers.get('content-type'));
			assert.strictEqual(await res.text(), unknown_body);
		}
		await test_app.cleanup();
	});

	/** The limiter fields of `AppServerContext`. */
	const LIMITER_NAMES = [
		'login_ip_rate_limiter',
		'signup_ip_rate_limiter',
		'bootstrap_ip_rate_limiter',
		'login_account_rate_limiter',
		'login_success_rate_limiter',
		'signup_account_rate_limiter',
		'action_ip_rate_limiter',
		'action_account_rate_limiter',
		'action_mutation_rate_limiter'
	] as const;

	test('disables every rate limiter, the action limiters included', async () => {
		let ctx: AppServerContext | null = null;
		const test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: (context) => {
				ctx = context;
				return test_route_factory(context);
			},
			db
		});
		for (const name of LIMITER_NAMES) assert.strictEqual(ctx![name], null, name);
		await test_app.cleanup();
	});

	test('a limiter passed through app_options wins over the disabled mode', async () => {
		const action_account_rate_limiter = create_rate_limiter({ cleanup_interval_ms: 0 });
		let ctx: AppServerContext | null = null;
		const test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: (context) => {
				ctx = context;
				return test_route_factory(context);
			},
			db,
			app_options: { action_account_rate_limiter }
		});
		assert.strictEqual(ctx!.action_account_rate_limiter, action_account_rate_limiter);
		assert.strictEqual(ctx!.action_ip_rate_limiter, null);
		await test_app.cleanup();
	});
});

describe('find_route_spec', () => {
	const specs: Array<RouteSpec> = [
		...prefix_route_specs('/api/account', [
			define_route({
				method: 'GET',
				path: '/probe',
				auth: { account: 'required', actor: 'none' },
				handler: () => route_raw({ status: 200 }),
				description: 'test',
				input: { safeParse: () => ({ success: true }) } as never,
				output: { safeParse: () => ({ success: true }) } as never
			}),
			define_route({
				method: 'POST',
				path: '/tokens/:id/revoke',
				auth: { account: 'required', actor: 'none' },
				handler: () => route_raw({ status: 200 }),
				description: 'test',
				input: { safeParse: () => ({ success: true }) } as never,
				output: { safeParse: () => ({ success: true }) } as never
			})
		])
	];

	test('exact match', () => {
		const result = find_route_spec(specs, 'GET', '/api/account/probe');
		assert.ok(result);
		assert.strictEqual(result.method, 'GET');
	});

	test('parameterized match', () => {
		const result = find_route_spec(specs, 'POST', '/api/account/tokens/tok_abc123/revoke');
		assert.ok(result);
		assert.strictEqual(result.path, '/api/account/tokens/:id/revoke');
	});

	test('returns undefined for no match', () => {
		const result = find_route_spec(specs, 'GET', '/nonexistent');
		assert.strictEqual(result, undefined);
	});
});

describe('find_auth_route', () => {
	const specs: Array<RouteSpec> = prefix_route_specs('/api/account', [
		define_route({
			method: 'POST',
			path: '/login',
			auth: { account: 'none', actor: 'none' },
			handler: () => route_raw({ status: 200 }),
			description: 'test',
			input: { safeParse: () => ({ success: true }) } as never,
			output: { safeParse: () => ({ success: true }) } as never
		})
	]);

	test('finds by suffix and method', () => {
		const result = find_auth_route(specs, '/login', 'POST');
		assert.ok(result);
		assert.strictEqual(result.path, '/api/account/login');
	});

	test('returns undefined for wrong method', () => {
		const result = find_auth_route(specs, '/login', 'GET');
		assert.strictEqual(result, undefined);
	});
});

describe('assert_response_matches_spec', () => {
	let db: Awaited<ReturnType<typeof default_db_factory.create>>;

	beforeAll(async () => {
		db = await default_db_factory.create();
	});

	beforeEach(async () => {
		for (const table of auth_integration_truncate_tables) {
			await db.query(`TRUNCATE ${table} CASCADE`);
		}
	});

	afterAll(async () => {
		await default_db_factory.close(db);
	});

	test('validates correct 200 response', async () => {
		const test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: test_route_factory,
			db
		});

		// `/api/account/logout` is a session-authenticated POST that still lives on REST.
		const res = await test_app.app.request('/api/account/logout', {
			method: 'POST',
			headers: test_app.create_session_headers({ 'content-type': 'application/json' }),
			body: JSON.stringify({})
		});
		assert.strictEqual(res.status, 200);

		// Should not throw
		await assert_response_matches_spec(test_app.route_specs, 'POST', '/api/account/logout', res);
	});

	test('validates correct 401 response', async () => {
		const test_app = await create_test_app({
			session_cookie_name: SESSION_COOKIE_NAME,
			create_route_specs: test_route_factory,
			db
		});

		const res = await test_app.app.request('/api/account/logout', {
			method: 'POST',
			headers: create_test_request_headers({
				'content-type': 'application/json'
			}),
			body: JSON.stringify({})
		});
		assert.strictEqual(res.status, 401);

		// Should not throw
		await assert_response_matches_spec(test_app.route_specs, 'POST', '/api/account/logout', res);
	});

	test('throws for missing route spec', async () => {
		const res = new Response('{}', { status: 200 });
		await assert_rejects(
			() => assert_response_matches_spec([], 'GET', '/nonexistent', res),
			/No route spec found/
		);
	});
});
