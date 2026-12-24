/**
 * Tests exercising the composable RPC test suites against local fixtures.
 *
 * Verifies that `describe_rpc_attack_surface_tests` and its internal
 * suites generate the expected test groups when given RPC endpoint specs.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import {
	array,
	literal,
	max_length,
	min_length,
	number,
	object,
	pipe,
	string,
	void as fuz_void
} from '@fuzdev/fuz_schema/schema.ts';

import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import type { RpcAction } from '#lib/actions/action_types.ts';
import { create_test_app_surface_spec } from '#lib/testing/stubs.ts';
import { AUTH_MIDDLEWARE_PATH } from '#lib/auth/middleware.ts';
import { create_health_route_spec } from '#lib/http/common_routes.ts';
import { describe_rpc_attack_surface_tests } from '#lib/testing/rpc_attack_surface.ts';
import type { RouteSpec } from '#lib/http/route_spec.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { RpcEndpointSpec } from '#lib/http/surface.ts';
import {
	create_rpc_post_init,
	create_rpc_get_url,
	create_rpc_request_text,
	rpc_call_raw,
	assert_jsonrpc_error_response,
	assert_jsonrpc_success_response,
	resolve_rpc_endpoints_for_setup
} from '#lib/testing/rpc_helpers.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { JSONRPC_VERSION } from '#lib/http/jsonrpc.ts';
import { ActingActor } from '#lib/primitive_schemas.ts';

const session_cookie_name = '__Host-test_rpc_session';

// --- Fixture action specs ---

const public_read_spec: RequestResponseActionSpec = {
	method: 'widget_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: fuz_void,
	output: object({ items: array(string) }),
	async: true,
	description: 'List widgets'
};

const authed_read_spec: RequestResponseActionSpec = {
	method: 'widget_get',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: object({ id: pipe(string, min_length(1)) }),
	output: object({ name: string }),
	async: true,
	description: 'Get a widget'
};

const admin_mutation_spec: RequestResponseActionSpec = {
	method: 'widget_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: true,
	input: object({ name: pipe(string, min_length(1), max_length(100)), acting: ActingActor }),
	output: object({ id: string }),
	async: true,
	description: 'Create a widget'
};

const keeper_spec: RequestResponseActionSpec = {
	method: 'widget_nuke',
	kind: 'request_response',
	initiator: 'frontend',
	auth: {
		account: 'required',
		actor: 'required',
		roles: ['keeper'],
		credential_types: ['daemon_token']
	},
	side_effects: true,
	input: object({ acting: ActingActor }),
	output: object({ ok: literal(true) }),
	async: true,
	description: 'Nuke all widgets'
};

const fixture_actions: Array<RpcAction> = [
	{ spec: public_read_spec, handler: () => ({ items: ['a'] }) },
	{ spec: authed_read_spec, handler: (input: any) => ({ name: `widget-${input.id}` }) },
	{ spec: admin_mutation_spec, handler: (input: any) => ({ id: `new-${input.name}` }) },
	{ spec: keeper_spec, handler: () => ({ ok: true }) }
];

const rpc_endpoint_spec: RpcEndpointSpec = {
	path: '/api/rpc',
	actions: fixture_actions
};

// RPC endpoints are auto-mounted by create_test_app_surface_spec from the
// `rpc_endpoints` option — no duplication here.
const create_route_specs = (_ctx: AppServerContext): Array<RouteSpec> => [];

const build = () =>
	create_test_app_surface_spec({
		session_cookie_name,
		create_route_specs,
		rpc_endpoints: [rpc_endpoint_spec]
	});

// --- Run the composable suite ---

describe_rpc_attack_surface_tests({
	surface_source: build(),
	roles: ['admin', 'keeper']
});

// --- Unit tests for rpc_helpers ---

describe('rpc_helpers', () => {
	test('create_rpc_post_init creates valid JSON-RPC envelope', () => {
		const init = create_rpc_post_init('my_method', { foo: 'bar' }, 42);
		assert.strictEqual(init.method, 'POST');
		const body = JSON.parse(init.body as string);
		assert.strictEqual(body.jsonrpc, JSONRPC_VERSION);
		assert.strictEqual(body.method, 'my_method');
		assert.deepStrictEqual(body.params, { foo: 'bar' });
		assert.strictEqual(body.id, 42);
	});

	test('create_rpc_post_init uses default id', () => {
		const init = create_rpc_post_init('m');
		const body = JSON.parse(init.body as string);
		assert.strictEqual(body.id, 'test');
	});

	test('create_rpc_post_init strips both undefined and null params', () => {
		// Pins the helper's null-stripping affordance — JSON-RPC 2.0 §4.2
		// forbids `params: null` on the wire, so the helper produces an
		// envelope without a `params` field for both `undefined` (the
		// void-input convention) and `null` (the legacy null-input shape).
		// Tests that need to construct a literal `"params": null` envelope
		// must build the body inline.
		const omitted = create_rpc_post_init('m').body as string;
		const undefined_params = create_rpc_post_init('m', undefined).body as string;
		const null_params = create_rpc_post_init('m', null).body as string;
		assert.strictEqual(undefined_params, omitted);
		assert.strictEqual(null_params, omitted);
		assert.ok(!Object.hasOwn(JSON.parse(omitted), 'params'));
	});

	test('create_rpc_get_url builds query string', () => {
		const url = create_rpc_get_url('/api/rpc', 'my_method', { a: 1 }, 'x');
		assert.ok(url.startsWith('/api/rpc?'));
		assert.ok(url.includes('method=my_method'));
		assert.ok(url.includes('id=x'));
		assert.ok(url.includes('params='));
	});

	test('create_rpc_get_url omits params for null', () => {
		const url = create_rpc_get_url('/api/rpc', 'my_method', null);
		assert.ok(!url.includes('params='));
	});

	test('create_rpc_request_text splices params_json verbatim', () => {
		assert.strictEqual(
			create_rpc_request_text('m', '{"limit":5.0,"offset":-0}', 'x'),
			'{"jsonrpc":"2.0","method":"m","id":"x","params":{"limit":5.0,"offset":-0}}'
		);
		assert.strictEqual(
			create_rpc_request_text('m', undefined, 1),
			'{"jsonrpc":"2.0","method":"m","id":1}'
		);
	});

	test('rpc_call_raw sends params_json verbatim on POST and GET', async () => {
		const seen: Array<{ url: string; body: string | null }> = [];
		const app = async (url: string, init?: RequestInit): Promise<Response> => {
			seen.push({ url, body: typeof init?.body === 'string' ? init.body : null });
			return new Response('{"jsonrpc":"2.0","id":"test","result":null}');
		};
		const params_json = '{"limit":1e1}';
		await rpc_call_raw({ app, path: '/api/rpc', method: 'm', params_json });
		await rpc_call_raw({ app, path: '/api/rpc', method: 'm', params_json, verb: 'GET' });
		assert.ok(seen[0]!.body!.endsWith(',"params":{"limit":1e1}}'), seen[0]!.body!);
		assert.strictEqual(new URL(seen[1]!.url, 'http://x').searchParams.get('params'), params_json);
		await assert_rejects(() =>
			rpc_call_raw({ app, path: '/api/rpc', method: 'm', params: {}, params_json })
		);
	});

	test('assert_jsonrpc_error_response validates structure', () => {
		const valid = { jsonrpc: '2.0', id: '1', error: { code: -32600, message: 'bad' } };
		assert_jsonrpc_error_response(valid);
		assert_jsonrpc_error_response(valid, JSONRPC_ERROR_CODES.invalid_request);
	});

	test('assert_jsonrpc_error_response rejects invalid', () => {
		assert.throws(() => assert_jsonrpc_error_response({ foo: 'bar' }));
	});

	test('assert_jsonrpc_success_response validates structure', () => {
		const valid = { jsonrpc: '2.0', id: '1', result: { ok: true } };
		assert_jsonrpc_success_response(valid);
	});

	test('assert_jsonrpc_success_response rejects invalid', () => {
		assert.throws(() => assert_jsonrpc_success_response({ error: { code: 1, message: 'bad' } }));
	});

	test('assert_jsonrpc_success_response validates result against output schema', () => {
		const schema = object({ name: string, count: number });
		const valid = { jsonrpc: '2.0', id: '1', result: { name: 'test', count: 5 } };
		assert_jsonrpc_success_response(valid, schema);
	});

	test('assert_jsonrpc_success_response rejects result mismatching output schema', () => {
		const schema = object({ name: string, count: number });
		const invalid = { jsonrpc: '2.0', id: '1', result: { name: 42 } };
		assert.throws(() => assert_jsonrpc_success_response(invalid, schema));
	});

	test('assert_jsonrpc_success_response without output schema skips result validation', () => {
		// result has unexpected shape but no schema to check — passes
		const valid = { jsonrpc: '2.0', id: '1', result: { anything: 'goes' } };
		assert_jsonrpc_success_response(valid);
	});

	test('resolve_rpc_endpoints_for_setup returns array form unchanged', () => {
		const input: Array<RpcEndpointSpec> = [{ path: '/api/rpc', actions: fixture_actions }];
		const resolved = resolve_rpc_endpoints_for_setup(input, session_cookie_name);
		assert.strictEqual(resolved, input);
	});

	test('resolve_rpc_endpoints_for_setup invokes factory twice with stub AppServerContexts for path-purity check', () => {
		let captured_ctx: AppServerContext | undefined;
		let call_count = 0;
		const factory = (ctx: AppServerContext): Array<RpcEndpointSpec> => {
			call_count++;
			captured_ctx = ctx;
			return [{ path: '/api/rpc', actions: fixture_actions }];
		};

		const resolved = resolve_rpc_endpoints_for_setup(factory, session_cookie_name);

		// Two invocations: one returned, one for the path-purity comparison.
		assert.strictEqual(call_count, 2);
		// Reference identity on `actions` confirms the returned array came
		// from the factory — a fabricated shape matching only on `path`
		// would not pin `actions` to the module-level `fixture_actions` ref.
		assert.strictEqual(resolved[0]?.actions, fixture_actions);
		if (!captured_ctx) throw new Error('factory should have been invoked with a ctx');
		assert.strictEqual(captured_ctx.session_cookie_name, session_cookie_name);
		// Stub ctx exposes `deps` and nulled rate limiters — enough for
		// canonical action factories like `create_standard_rpc_actions`.
		assert.ok(captured_ctx.deps);
		assert.strictEqual(captured_ctx.login_ip_rate_limiter, null);
	});

	test('resolve_rpc_endpoints_for_setup throws when factory is not path-pure', () => {
		let call_count = 0;
		const drifting_factory = (): Array<RpcEndpointSpec> => {
			call_count++;
			return [
				{
					path: call_count === 1 ? '/api/rpc' : '/api/rpc-drifted',
					actions: fixture_actions
				}
			];
		};

		assert.throws(
			() => resolve_rpc_endpoints_for_setup(drifting_factory, session_cookie_name),
			/not path-pure/
		);
	});

	test('resolve_rpc_endpoints_for_setup throws when factory drifts on action method list', () => {
		let call_count = 0;
		const drifting_factory = (): Array<RpcEndpointSpec> => {
			call_count++;
			return [
				{
					path: '/api/rpc',
					actions: call_count === 1 ? fixture_actions : []
				}
			];
		};

		assert.throws(
			() => resolve_rpc_endpoints_for_setup(drifting_factory, session_cookie_name),
			/not path-pure/
		);
	});
});

// --- ws_endpoints thread-through ---
//
// `create_test_app_surface_spec` mirrors `create_app_server`'s auto-mount
// for both `rpc_endpoints` and `ws_endpoints` so consumer attack-surface
// tests see the same surface production wires. Without this the rpc
// thread-through was tested via the `describe_rpc_attack_surface_tests`
// run above, but the ws thread-through had no coverage — drift between
// production and tests would surface as a missing WS section in
// snapshots without an obvious cause.

describe('create_test_app_surface_spec — ws_endpoints', () => {
	const ws_endpoint_spec = {
		path: '/api/ws',
		allowed_origins: [] as ReadonlyArray<RegExp>,
		actions: fixture_actions
	};

	test('array form threads ws_endpoints into the generated surface', () => {
		const spec = create_test_app_surface_spec({
			session_cookie_name,
			create_route_specs: () => [],
			ws_endpoints: [ws_endpoint_spec]
		});

		assert.strictEqual(spec.surface.ws_endpoints.length, 1);
		assert.strictEqual(spec.surface.ws_endpoints[0]!.path, '/api/ws');
		assert.strictEqual(spec.ws_endpoints.length, 1);
		assert.strictEqual(spec.ws_endpoints[0]!.path, '/api/ws');
	});

	test('factory form threads ws_endpoints and receives a stub AppServerContext', () => {
		let captured_ctx: AppServerContext | undefined;
		const spec = create_test_app_surface_spec({
			session_cookie_name,
			create_route_specs: () => [],
			ws_endpoints: (ctx) => {
				captured_ctx = ctx;
				return [ws_endpoint_spec];
			}
		});

		assert.isDefined(captured_ctx);
		assert.isDefined(captured_ctx.deps);
		assert.strictEqual(spec.surface.ws_endpoints.length, 1);
		assert.strictEqual(spec.surface.ws_endpoints[0]!.path, '/api/ws');
	});

	test('omitting ws_endpoints leaves the surface ws section empty (no implicit default)', () => {
		const spec = create_test_app_surface_spec({
			session_cookie_name,
			create_route_specs: () => []
		});
		assert.strictEqual(spec.surface.ws_endpoints.length, 0);
		assert.strictEqual(spec.ws_endpoints.length, 0);
	});
});

// --- auth-scope check ---
//
// `create_test_app_surface_spec` runs the same `assert_endpoint_in_auth_scope`
// `create_app_server` does, so a surface snapshot never records an endpoint
// the real server refuses to start with.

describe('create_test_app_surface_spec — auth scope', () => {
	test('throws for an rpc_endpoints path outside AUTH_MIDDLEWARE_PATH', () => {
		assert.throws(
			() =>
				create_test_app_surface_spec({
					session_cookie_name,
					create_route_specs: () => [],
					rpc_endpoints: [{ path: '/rpc', actions: fixture_actions }]
				}),
			`rpc_endpoints path /rpc is outside the auth middleware's scope (${AUTH_MIDDLEWARE_PATH})`
		);
	});

	test('throws for a ws_endpoints path outside AUTH_MIDDLEWARE_PATH', () => {
		for (const path of ['/ws', '/apiws']) {
			assert.throws(
				() =>
					create_test_app_surface_spec({
						session_cookie_name,
						create_route_specs: () => [],
						ws_endpoints: [{ path, allowed_origins: [], actions: fixture_actions }]
					}),
				`ws_endpoints path ${path} is outside the auth middleware's scope (${AUTH_MIDDLEWARE_PATH})`
			);
		}
	});

	test('accepts the bare scope prefix /api, as Hono matches it', () => {
		const spec = create_test_app_surface_spec({
			session_cookie_name,
			create_route_specs: () => [],
			rpc_endpoints: [{ path: '/api', actions: fixture_actions }],
			ws_endpoints: [{ path: '/api', allowed_origins: [], actions: fixture_actions }]
		});
		assert.strictEqual(spec.surface.rpc_endpoints[0]!.path, '/api');
		assert.strictEqual(spec.surface.ws_endpoints[0]!.path, '/api');
	});

	test('throws for a carve-out that overlaps the auth scope, as create_app_server does', () => {
		for (const path of ['/api/*', '/api/account/*', '/api/rpc']) {
			assert.throws(
				() =>
					create_test_app_surface_spec({
						session_cookie_name,
						create_route_specs: () => [],
						rpc_endpoints: [{ path: '/api/rpc', actions: fixture_actions }],
						origin_carve_outs: [{ path, reason: 'too wide on purpose' }]
					}),
				`origin carve-out ${path} overlaps the auth middleware's scope (${AUTH_MIDDLEWARE_PATH})`
			);
		}
	});

	test('throws for a credential-minting route outside the auth scope, as create_app_server does', () => {
		assert.throws(
			() =>
				create_test_app_surface_spec({
					session_cookie_name,
					create_route_specs: () => [
						{
							...create_health_route_spec(),
							method: 'POST',
							path: '/auth/login',
							mints_credential: true
						}
					],
					origin_carve_outs: [{ path: '/auth/*', reason: 'login CSRF on purpose' }]
				}),
			`route POST /auth/login mints a credential but is outside the auth middleware's scope (${AUTH_MIDDLEWARE_PATH})`
		);
	});

	test("a carve-out keeps the origin check's 403 off the routes it covers, and only those", () => {
		const spec = create_test_app_surface_spec({
			session_cookie_name,
			create_route_specs: () => [
				create_health_route_spec(),
				{ ...create_health_route_spec(), path: '/hooks/push' }
			],
			origin_carve_outs: [{ path: '/hooks/*', reason: 'refuses browser callers itself' }],
			// the host gate's 403 would cover every route
			host_gate: false
		});
		const origin = spec.surface.middleware.find((m) => m.name === 'origin')!;
		assert.deepStrictEqual(origin.carve_outs, [
			{ path: '/hooks/*', reason: 'refuses browser callers itself' }
		]);
		const statuses = (path: string): Array<string> =>
			Object.keys(spec.surface.routes.find((r) => r.path === path)!.error_schemas ?? {});
		assert.include(statuses('/health'), '403');
		assert.notInclude(statuses('/hooks/push'), '403');
	});

	test('an origin-less ws spec without allowed_origins names the fix', () => {
		assert.throws(
			() =>
				create_test_app_surface_spec({
					session_cookie_name,
					create_route_specs: () => [],
					ws_endpoints: [{ path: '/api/ws', actions: fixture_actions }]
				}),
			"create_test_app_surface_spec's allowed_origins option"
		);
	});
});
