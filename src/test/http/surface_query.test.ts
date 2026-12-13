/**
 * Tests for surface query functions.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { literal, number, object, optional, string } from '@fuzdev/fuz_schema/schema.ts';

import {
	filter_protected_routes,
	filter_public_routes,
	filter_role_routes,
	filter_keeper_routes,
	filter_credential_gated_routes,
	filter_routes_with_input,
	filter_routes_with_params,
	filter_routes_with_query,
	format_route_key,
	surface_auth_summary,
	surface_event_param_names
} from '#lib/http/surface_query.ts';
import { generate_app_surface, type AppSurface, type AppSurfaceEvent } from '#lib/http/surface.ts';
import { define_route, type RouteSpec } from '#lib/http/route_spec.ts';
import type { MiddlewareSpec } from '#lib/http/middleware_spec.ts';
import { stub_handler, stub_mw } from '#lib/testing/stubs.ts';
import { is_public_auth } from '#lib/http/auth_shape.ts';

const test_middleware: Array<MiddlewareSpec> = [
	{ name: 'origin', path: '/api/*', handler: stub_mw }
];

const test_specs: Array<RouteSpec> = [
	define_route({
		method: 'GET',
		path: '/health',
		auth: { account: 'none', actor: 'none' },
		handler: stub_handler,
		description: 'Health check',
		input: literal(null),
		output: literal(null)
	}),
	define_route({
		method: 'POST',
		path: '/api/login',
		auth: { account: 'none', actor: 'none' },
		handler: stub_handler,
		description: 'Login',
		input: object({ username: string }),
		output: literal(null)
	}),
	define_route({
		method: 'GET',
		path: '/api/me',
		auth: { account: 'required', actor: 'none' },
		handler: stub_handler,
		description: 'Current user',
		input: literal(null),
		output: literal(null)
	}),
	define_route({
		method: 'POST',
		path: '/api/admin/grant',
		auth: { account: 'required', actor: 'required', roles: ['admin'] },
		handler: stub_handler,
		description: 'Grant role',
		input: object({ role: string }),
		output: literal(null)
	}),
	define_route({
		method: 'DELETE',
		path: '/api/admin/revoke',
		auth: { account: 'required', actor: 'required', roles: ['admin'] },
		handler: stub_handler,
		description: 'Revoke role',
		input: literal(null),
		output: literal(null)
	}),
	define_route({
		method: 'POST',
		path: '/api/keeper/sync',
		auth: {
			account: 'required',
			actor: 'required',
			roles: ['keeper'],
			credential_types: ['daemon_token']
		},
		handler: stub_handler,
		description: 'Keeper sync',
		input: literal(null),
		output: literal(null)
	}),
	define_route({
		method: 'GET',
		path: '/api/accounts/:id',
		auth: { account: 'required', actor: 'required', roles: ['admin'] },
		handler: stub_handler,
		description: 'Get account by id',
		input: literal(null),
		output: literal(null),
		params: object({ id: string })
	}),
	define_route({
		method: 'GET',
		path: '/api/audit-log',
		auth: { account: 'required', actor: 'required', roles: ['admin'] },
		handler: stub_handler,
		description: 'Audit log',
		input: literal(null),
		output: literal(null),
		query: object({ limit: optional(number) })
	}),
	define_route({
		method: 'POST',
		path: '/api/account/login',
		auth: { account: 'none', actor: 'none' },
		handler: stub_handler,
		description: 'Login with rate limit',
		input: object({ username: string }),
		output: literal(null),
		rate_limit: 'ip'
	}),
	define_route({
		// A session-channel gate with no role — the shape `POST /logout` and
		// `POST /password` carry. It answers to neither the keeper filter nor
		// `is_plain_authenticated_auth`, so before the `credential`
		// bucket it fell through to `'other'` and went uncounted.
		method: 'POST',
		path: '/api/account/token',
		auth: { account: 'required', actor: 'none', credential_types: ['session'] },
		handler: stub_handler,
		description: 'Mint an api token',
		input: literal(null),
		output: literal(null)
	})
];

const build_surface = (): AppSurface =>
	generate_app_surface({ middleware_specs: test_middleware, route_specs: test_specs });

describe('filter_protected_routes', () => {
	test('excludes public routes', () => {
		const result = filter_protected_routes(build_surface());
		assert.strictEqual(result.length, 7);
		assert.ok(result.every((r) => !is_public_auth(r.auth)));
	});
});

describe('filter_public_routes', () => {
	test('includes only public routes', () => {
		const result = filter_public_routes(build_surface());
		assert.strictEqual(result.length, 3);
		assert.ok(result.every((r) => is_public_auth(r.auth)));
	});
});

describe('filter_role_routes', () => {
	test('includes any route with a non-empty roles array', () => {
		const result = filter_role_routes(build_surface());
		// 4 admin + 1 keeper — keeper carries `roles: ['keeper']` so it is also a role route.
		assert.strictEqual(result.length, 5);
		assert.ok(result.every((r) => !!r.auth.roles?.length));
	});
});

describe('filter_keeper_routes', () => {
	test('includes only keeper routes', () => {
		const result = filter_keeper_routes(build_surface());
		assert.strictEqual(result.length, 1);
		assert.strictEqual(result[0]!.path, '/api/keeper/sync');
	});
});

describe('filter_routes_with_input', () => {
	test('includes only routes with non-null input schema', () => {
		const result = filter_routes_with_input(build_surface());
		assert.strictEqual(result.length, 3);
		assert.ok(result.every((r) => r.input_schema !== null));
	});
});

describe('filter_routes_with_params', () => {
	test('includes only routes with non-null params schema', () => {
		const result = filter_routes_with_params(build_surface());
		assert.strictEqual(result.length, 1);
		assert.strictEqual(result[0]!.path, '/api/accounts/:id');
	});
});

describe('filter_routes_with_query', () => {
	test('includes only routes with non-null query schema', () => {
		const result = filter_routes_with_query(build_surface());
		assert.strictEqual(result.length, 1);
		assert.strictEqual(result[0]!.path, '/api/audit-log');
	});
});

describe('format_route_key', () => {
	test('formats as METHOD /path', () => {
		const surface = build_surface();
		assert.strictEqual(format_route_key(surface.routes[0]!), 'GET /health');
		assert.strictEqual(format_route_key(surface.routes[1]!), 'POST /api/login');
	});
});

describe('filter_credential_gated_routes', () => {
	test('includes every channel gate, not just keeper', () => {
		const result = filter_credential_gated_routes(build_surface());
		assert.deepStrictEqual(result.map((r) => r.path).sort(), [
			'/api/account/token',
			'/api/keeper/sync'
		]);
	});

	test('is a superset of filter_keeper_routes', () => {
		const surface = build_surface();
		const keeper_paths = new Set(filter_keeper_routes(surface).map((r) => r.path));
		const gated_paths = new Set(filter_credential_gated_routes(surface).map((r) => r.path));
		assert.ok([...keeper_paths].every((p) => gated_paths.has(p)));
	});
});

describe('surface_auth_summary', () => {
	test('counts all auth types', () => {
		const summary = surface_auth_summary(build_surface());
		assert.strictEqual(summary.none, 3);
		assert.strictEqual(summary.authenticated, 1);
		assert.strictEqual(summary.role.get('admin'), 4);
		assert.strictEqual(summary.credential.get('session'), 1);
		assert.strictEqual(summary.keeper, 1);
		assert.strictEqual(summary.other, 0);
	});

	test('keeper names the route, a session gate does not — the audit stream shape', () => {
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [
				define_route({
					method: 'GET',
					path: '/api/admin/audit/stream',
					auth: {
						account: 'required',
						actor: 'required',
						roles: ['admin'],
						credential_types: ['session']
					},
					handler: stub_handler,
					description: 'Audit stream',
					input: literal(null),
					output: literal(null)
				})
			]
		});
		const summary = surface_auth_summary(surface);
		assert.deepStrictEqual([...summary.role], [['admin', 1]]);
		assert.strictEqual(summary.credential.size, 0);
		assert.strictEqual(summary.keeper, 0);
	});

	test('role map has correct entries', () => {
		const summary = surface_auth_summary(build_surface());
		assert.strictEqual(summary.role.size, 1);
		assert.ok(summary.role.has('admin'));
	});
});

describe('surface_event_param_names', () => {
	const event_with = (params_schema: unknown): AppSurfaceEvent => ({
		method: 'thing_changed',
		description: '',
		channel: null,
		params_schema
	});

	test("names an object schema's properties in order", () => {
		const schema = {
			type: 'object',
			properties: { id: { type: 'string' }, count: { type: 'number' } },
			required: ['id', 'count']
		};
		assert.deepStrictEqual(surface_event_param_names(event_with(schema)), ['id', 'count']);
	});

	test.each([
		['a primitive schema', { type: 'string' }],
		['an array schema', { type: 'array', items: { type: 'string' } }],
		['a union schema', { anyOf: [{ type: 'string' }, { type: 'number' }] }],
		['an object with no properties', { type: 'object' }],
		['a non-object `properties`', { properties: ['id'] }],
		['a null `properties`', { properties: null }],
		['no schema', null],
		['a non-object schema', 'string']
	])('names nothing for %s', (_label, schema) => {
		assert.deepStrictEqual(surface_event_param_names(event_with(schema)), []);
	});
});
