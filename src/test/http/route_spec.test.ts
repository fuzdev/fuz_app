/**
 * Tests for backend_route_spec.ts — introspectable route spec system.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { Hono } from 'hono';
import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	boolean,
	literal,
	min_length,
	number,
	object,
	pipe,
	string,
	with_default
} from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import {
	apply_middleware_specs,
	apply_route_specs,
	define_route,
	prefix_route_specs,
	type RouteSpec
} from '#lib/http/route_spec.ts';
import { route_ok } from '#lib/http/route_result.ts';
import { env_integer } from '#lib/env/env_schemas.ts';
import { fuz_auth_guard_resolver } from '#lib/auth/auth_guard_resolver.ts';
import type { MiddlewareSpec } from '#lib/http/middleware_spec.ts';
import { generate_app_surface, events_to_surface } from '#lib/http/surface.ts';
import {
	middleware_applies,
	middleware_paths_overlap,
	schema_to_surface
} from '#lib/http/schema_helpers.ts';
import type { EventSpec } from '#lib/realtime/sse.ts';
import { REQUEST_CONTEXT_KEY } from '#lib/auth/request_context.ts';
import {
	token_scope_full,
	token_scope_methods,
	token_scope_denied_body,
	type TokenScope
} from '#lib/auth/token_scope.ts';
import {
	RESOLVED_AUTH_KEY,
	TEST_CONTEXT_PRESET,
	TEST_CONTEXT_PRESET_KEY
} from '#lib/hono_context.ts';
import { create_test_resolved_auth } from '#lib/testing/resolved_auth.ts';
import { create_test_context } from '#lib/testing/entities.ts';
import {
	REST_INVALID_CREDENTIALS,
	REST_RATE_LIMIT_EXCEEDED,
	rest_error
} from '#lib/http/error_schemas.ts';
import { create_stub_db, stub_handler } from '#lib/testing/stubs.ts';
import { DbCheckoutError } from '#lib/db/db_checkout_error.ts';
import {
	ThrownJsonrpcError,
	JSONRPC_ERROR_CODES,
	jsonrpc_errors
} from '#lib/http/jsonrpc_errors.ts';
import { ForeignRpcError, SecondCopyThrownJsonrpcError } from './thrown_jsonrpc_error_helpers.ts';
import { ActingActor, Uuid } from '#lib/primitive_schemas.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';

const log = new Logger('test', { level: 'off' });
const db = create_stub_db();

describe('apply_route_specs', () => {
	test('registers a GET route', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => route_ok({ ok: true }),
				description: 'Test route',
				input: literal(null),
				output: object({ ok: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.ok, true);
	});

	test('registers a POST route', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'POST',
				path: '/create',
				auth: { account: 'none', actor: 'none' },
				handler: () => route_ok({ created: true }),
				description: 'Create route',
				input: literal(null),
				output: object({ created: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/create', {
			method: 'POST',
			headers: { 'content-type': 'application/json' }
		});
		assert.strictEqual(res.status, 200);
	});

	test('auth none adds no guard', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/public',
				auth: { account: 'none', actor: 'none' },
				handler: () => route_ok({ public: true }),
				description: 'Public route',
				input: literal(null),
				output: object({ public: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/public');
		assert.strictEqual(res.status, 200);
	});

	test('auth authenticated returns 401 when unauthenticated', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/protected',
				auth: { account: 'required', actor: 'none' },
				handler: () => route_ok({ secret: true }),
				description: 'Protected route',
				input: literal(null),
				output: object({ secret: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/protected');
		assert.strictEqual(res.status, 401);
	});

	test('auth authenticated passes when authenticated', async () => {
		const app = new Hono();
		// Set request context before the route
		app.use('/*', async (c, next) => {
			const ctx = create_test_context();
			(c as any).set(
				RESOLVED_AUTH_KEY,
				create_test_resolved_auth({ credential_type: 'session', account: ctx.account })
			);
			(c as any).set(REQUEST_CONTEXT_KEY, ctx);
			(c as any).set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET);
			await next();
		});
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/protected',
				auth: { account: 'required', actor: 'none' },
				handler: () => route_ok({ secret: true }),
				description: 'Protected route',
				input: literal(null),
				output: object({ secret: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/protected');
		assert.strictEqual(res.status, 200);
	});

	test('auth role returns 401 when unauthenticated', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'POST',
				path: '/admin',
				auth: { account: 'required', actor: 'required', roles: ['admin'] },
				handler: () => route_ok({ admin: true }),
				description: 'Admin route',
				query: object({ acting: ActingActor }),
				input: literal(null),
				output: object({ admin: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/admin', {
			method: 'POST',
			headers: { 'content-type': 'application/json' }
		});
		assert.strictEqual(res.status, 401);
	});

	test('auth role returns 403 when wrong role', async () => {
		const app = new Hono();
		app.use('/*', async (c, next) => {
			const ctx = create_test_context([{ role: 'viewer' }]);
			(c as any).set(
				RESOLVED_AUTH_KEY,
				create_test_resolved_auth({ credential_type: 'session', account: ctx.account })
			);
			(c as any).set(REQUEST_CONTEXT_KEY, ctx);
			(c as any).set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET);
			await next();
		});
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'POST',
				path: '/admin',
				auth: { account: 'required', actor: 'required', roles: ['admin'] },
				handler: () => route_ok({ admin: true }),
				description: 'Admin route',
				query: object({ acting: ActingActor }),
				input: literal(null),
				output: object({ admin: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/admin', {
			method: 'POST',
			headers: { 'content-type': 'application/json' }
		});
		assert.strictEqual(res.status, 403);
	});

	test('auth role passes with correct role', async () => {
		const app = new Hono();
		app.use('/*', async (c, next) => {
			const ctx = create_test_context([{ role: 'admin' }]);
			(c as any).set(
				RESOLVED_AUTH_KEY,
				create_test_resolved_auth({ credential_type: 'session', account: ctx.account })
			);
			(c as any).set(REQUEST_CONTEXT_KEY, ctx);
			(c as any).set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET);
			await next();
		});
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'POST',
				path: '/admin',
				auth: { account: 'required', actor: 'required', roles: ['admin'] },
				handler: () => route_ok({ admin: true }),
				description: 'Admin route',
				query: object({ acting: ActingActor }),
				input: literal(null),
				output: object({ admin: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/admin', {
			method: 'POST',
			headers: { 'content-type': 'application/json' }
		});
		assert.strictEqual(res.status, 200);
	});
});

describe('auth.required_scope', () => {
	/**
	 * Mount one role-gated route declaring `required_scope`, under a caller
	 * holding `role` and the given scope.
	 */
	const build_app = (
		role: string,
		scope: TokenScope,
		required_scope = 'surface:audit_stream'
	): Hono => {
		const app = new Hono();
		app.use('/*', async (c, next) => {
			const ctx = create_test_context([{ role }]);
			(c as any).set(
				RESOLVED_AUTH_KEY,
				create_test_resolved_auth({
					credential_type: 'api_token',
					account: ctx.account,
					scope
				})
			);
			(c as any).set(REQUEST_CONTEXT_KEY, ctx);
			(c as any).set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET);
			await next();
		});
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/stream',
				auth: {
					account: 'required',
					actor: 'required',
					roles: ['admin'],
					required_scope
				},
				handler: () => route_ok({ streamed: true }),
				description: 'Scope-gated route',
				query: object({ acting: ActingActor }),
				input: literal(null),
				output: object({ streamed: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});
		return app;
	};

	test('a narrowed token is refused with the surface denial', async () => {
		const res = await build_app('admin', token_scope_methods(['cell_get'])).request('/stream');
		assert.strictEqual(res.status, 403);
		assert.deepStrictEqual(await res.json(), token_scope_denied_body('surface:audit_stream'));
	});

	test('a full token reaches the handler', async () => {
		const res = await build_app('admin', token_scope_full()).request('/stream');
		assert.strictEqual(res.status, 200);
	});

	/**
	 * The gate stands alone, with no role or actor gate to mount beside: a
	 * route that admits any account still refuses a narrowed token, since
	 * answering it would hand the token a non-RPC surface as its account.
	 */
	test('an account-only route refuses a narrowed token and admits a full one', async () => {
		const build_account_only_app = (scope: TokenScope): Hono => {
			const app = new Hono();
			app.use('/*', async (c, next) => {
				const ctx = create_test_context();
				(c as any).set(
					RESOLVED_AUTH_KEY,
					create_test_resolved_auth({
						credential_type: 'api_token',
						account: ctx.account,
						scope
					})
				);
				(c as any).set(REQUEST_CONTEXT_KEY, ctx);
				(c as any).set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET);
				await next();
			});
			const specs: Array<RouteSpec> = [
				define_route({
					method: 'GET',
					path: '/probe',
					auth: { account: 'required', actor: 'none', required_scope: 'surface:probe' },
					handler: () => route_ok({ ok: true }),
					description: 'Account-only scope-gated route',
					input: literal(null),
					output: object({ ok: literal(true) })
				})
			];
			apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
				record_role_snapshot_refusal: null,
				inbound_budget: new InboundBytesBudget()
			});
			return app;
		};
		const refused = await build_account_only_app(token_scope_methods(['account_verify'])).request(
			'/probe'
		);
		assert.strictEqual(refused.status, 403);
		assert.deepStrictEqual(await refused.json(), token_scope_denied_body('surface:probe'));
		const admitted = await build_account_only_app(token_scope_full()).request('/probe');
		assert.strictEqual(admitted.status, 200);
	});

	/**
	 * The ordering half, and the reason this slot exists rather than an
	 * in-handler check: the handler runs after the role gate, so a narrowed
	 * token whose account also lacks the role would be told about the
	 * deployment's role structure by a credential the scope gate was never
	 * going to admit. Rust runs its rule-3 checks before the role gate; this
	 * is where TS matches it.
	 */
	test('scope is decided before the role gate', async () => {
		const res = await build_app('viewer', token_scope_methods(['cell_get'])).request('/stream');
		assert.strictEqual(res.status, 403);
		assert.deepStrictEqual(
			await res.json(),
			token_scope_denied_body('surface:audit_stream'),
			'a narrowed token lacking the role must hear about its scope, not the role'
		);
	});

	/**
	 * The `rpc:` arm is refused at registration. A route never reaches the
	 * dispatcher's per-method gate, so `rpc:<method>` on a route would put a
	 * method name in front of a REST handler no method gate guards — and a
	 * narrowed token listing that method would walk onto a non-RPC surface.
	 */
	test('an rpc capability is refused on a route', () => {
		for (const capability of ['rpc:thing_create', 'rpc:peer/ping']) {
			assert.throws(
				() => build_app('admin', token_scope_full(), capability),
				/not a valid token-scope capability for a route/u,
				`expected "${capability}" to be refused at registration`
			);
		}
	});

	/**
	 * The vocabulary is open on the identifier and closed on the prefix. A
	 * consumer names its own surface without registering it — the name decides
	 * nothing, since rule 3 is all-or-nothing — but an unknown section would
	 * put an unreadable capability on the wire.
	 */
	test('a consumer surface name is admitted, a malformed capability is not', async () => {
		const res = await build_app(
			'admin',
			token_scope_methods(['cell_get']),
			'surface:file_store'
		).request('/stream');
		assert.strictEqual(res.status, 403);
		assert.deepStrictEqual(await res.json(), token_scope_denied_body('surface:file_store'));

		for (const bad of [
			'not_a_capability',
			'surface:',
			'rpc:',
			'surface:Not Valid',
			'surface:file__store',
			'surface:file___store',
			'files:read'
		]) {
			assert.throws(
				() =>
					fuz_auth_guard_resolver({
						account: 'required',
						actor: 'required',
						required_scope: bad
					}),
				/not a valid token-scope capability/u,
				`expected "${bad}" to be refused at registration`
			);
		}
	});

	/**
	 * The leaf invariant, extended to this field. On an unrestricted route the
	 * same holder reaches the handler by dropping the credential, so the guard
	 * would read as a control and enforce nothing — the shape
	 * `compile_action_registry` refuses on an `ActionSpec` for the same reason.
	 * `assert_route_auth_invariants` can't carry this one (it would need
	 * `auth/`'s capability vocabulary), so the resolver is where it lands.
	 */
	test('a scope gate on an unrestricted route is refused at registration', () => {
		assert.throws(
			() =>
				fuz_auth_guard_resolver({
					account: 'none',
					actor: 'none',
					required_scope: 'surface:audit_stream'
				}),
			/unrestricted route/u
		);
	});
});

describe('query validation', () => {
	test('validates query params and sets validated_query', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/search',
				auth: { account: 'none', actor: 'none' },
				handler: (route) => route_ok({ query: route.query.q }),
				description: 'Search',
				query: object({ q: pipe(string, min_length(1)) }),
				input: literal(null),
				output: object({ query: string })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/search?q=hello');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.query, 'hello');
	});

	test('returns 400 for missing required query param', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/search',
				auth: { account: 'none', actor: 'none' },
				handler: () => route_ok({ ok: true }),
				description: 'Search',
				query: object({ q: pipe(string, min_length(1)) }),
				input: literal(null),
				output: object({ ok: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/search');
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.deepStrictEqual(body, {
			error: 'invalid_query_params',
			issues: [
				{
					kind: 'string',
					path: ['q'],
					expected: 'string',
					received: 'undefined',
					message: 'q: expected string, received undefined'
				}
			]
		});
	});

	test('returns 400 for extra unknown query param with a strict object', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/search',
				auth: { account: 'none', actor: 'none' },
				handler: () => route_ok({ ok: true }),
				description: 'Search',
				query: object({ q: string }),
				input: literal(null),
				output: object({ ok: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/search?q=test&extra=bad');
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.deepStrictEqual(body, {
			error: 'invalid_query_params',
			issues: [
				{
					kind: 'unknown_key',
					path: ['extra'],
					expected: 'no unknown keys',
					received: 'string',
					message: 'extra: expected no unknown keys, received string'
				}
			]
		});
	});

	test('no query schema skips validation', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => route_ok({ ok: true }),
				description: 'Test',
				input: literal(null),
				output: object({ ok: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test?anything=works');
		assert.strictEqual(res.status, 200);
	});
});

describe('route params validation', () => {
	test('returns 400 with the issues for a param failing its schema', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/things/:id',
				auth: { account: 'none', actor: 'none' },
				handler: () => route_ok({ ok: true }),
				description: 'Get a thing',
				params: object({ id: Uuid }),
				input: literal(null),
				output: object({ ok: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/things/nope');
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.deepStrictEqual(body, {
			error: 'invalid_route_params',
			issues: [
				{
					kind: 'uuid',
					path: ['id'],
					expected: 'uuid',
					received: 'string',
					message: 'id: expected uuid, received string'
				}
			]
		});
	});
});

describe('apply_middleware_specs', () => {
	test('applies middleware to matching paths', async () => {
		const app = new Hono();
		let middleware_ran = false;
		const specs: Array<MiddlewareSpec> = [
			{
				name: 'test_mw',
				path: '/api/*',
				handler: async (_c, next) => {
					middleware_ran = true;
					await next();
				}
			}
		];
		apply_middleware_specs(app, specs);
		app.get('/api/test', (c) => c.json({ ok: true }));

		await app.request('/api/test');
		assert.strictEqual(middleware_ran, true);
	});
});

describe('prefix_route_specs', () => {
	test('prepends prefix to all paths', () => {
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/list',
				auth: { account: 'none', actor: 'none' },
				handler: stub_handler,
				description: 'List items',
				input: literal(null),
				output: literal(null)
			}),
			define_route({
				method: 'POST',
				path: '/create',
				auth: { account: 'required', actor: 'none' },
				handler: stub_handler,
				description: 'Create item',
				input: literal(null),
				output: literal(null)
			})
		];

		const prefixed = prefix_route_specs('/api/items', specs);
		assert.strictEqual(prefixed[0]!.path, '/api/items/list');
		assert.strictEqual(prefixed[1]!.path, '/api/items/create');
	});

	test('uses prefix as path for root routes', () => {
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/',
				auth: { account: 'none', actor: 'none' },
				handler: stub_handler,
				description: 'Root route',
				input: literal(null),
				output: literal(null)
			}),
			define_route({
				method: 'GET',
				path: '/:id',
				auth: { account: 'none', actor: 'none' },
				handler: stub_handler,
				description: 'Sub route',
				input: literal(null),
				output: literal(null)
			})
		];

		const prefixed = prefix_route_specs('/api/items', specs);
		assert.strictEqual(prefixed[0]!.path, '/api/items');
		assert.strictEqual(prefixed[1]!.path, '/api/items/:id');
	});

	test('preserves other spec properties', () => {
		const handler = stub_handler;
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'DELETE',
				path: '/:id',
				auth: {
					account: 'required',
					actor: 'required',
					roles: ['keeper'],
					credential_types: ['daemon_token']
				},
				handler,
				description: 'Delete item',
				input: literal(null),
				output: literal(null)
			})
		];

		const prefixed = prefix_route_specs('/items', specs);
		assert.strictEqual(prefixed[0]!.method, 'DELETE');
		assert.deepStrictEqual(prefixed[0]!.auth, {
			account: 'required',
			actor: 'required',
			roles: ['keeper'],
			credential_types: ['daemon_token']
		});
		assert.strictEqual(prefixed[0]!.handler, specs[0]!.handler);
		assert.strictEqual(prefixed[0]!.description, 'Delete item');
	});

	test('throws on duplicate method+path', () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/items',
				auth: { account: 'none', actor: 'none' },
				handler: stub_handler,
				description: 'First',
				input: literal(null),
				output: literal(null)
			}),
			define_route({
				method: 'GET',
				path: '/items',
				auth: { account: 'none', actor: 'none' },
				handler: stub_handler,
				description: 'Second',
				input: literal(null),
				output: literal(null)
			})
		];
		assert.throws(
			() =>
				apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
					record_role_snapshot_refusal: null,
					inbound_budget: new InboundBytesBudget()
				}),
			/Duplicate route: GET \/items/
		);
	});

	test('duplicate detection fires before invariant-2 check when both apply', () => {
		// First spec valid (declares `acting?: ActingActor` on query, as
		// keeper db routes do); second spec is its duplicate AND violates
		// invariant 2 (acting slot missing). The duplicate-route error is
		// the actionable signal — the operator registered the same path
		// twice and the second copy drifted. Reporting the biconditional
		// throw first would send them chasing a schema-shape problem in
		// the second spec when the real fix is to drop the duplicate
		// registration. Pins the ordering inside `apply_route_specs`.
		const app = new Hono();
		const keeper_auth = {
			account: 'required',
			actor: 'required',
			roles: ['keeper'],
			credential_types: ['daemon_token']
		} as const;
		const valid_spec = define_route({
			method: 'GET',
			path: '/items',
			auth: keeper_auth,
			handler: stub_handler,
			description: 'Valid keeper spec',
			input: literal(null),
			query: object({ acting: ActingActor }),
			output: literal(null)
		});
		const violating_duplicate: RouteSpec = {
			...valid_spec,
			query: undefined,
			description: 'Duplicate of valid_spec, missing acting'
		};
		assert.throws(
			() =>
				apply_route_specs(
					app,
					[valid_spec, violating_duplicate],
					fuz_auth_guard_resolver,
					log,
					db,
					{ record_role_snapshot_refusal: null, inbound_budget: new InboundBytesBudget() }
				),
			/Duplicate route: GET \/items/
		);
	});

	test('allows same path with different methods', () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/items',
				auth: { account: 'none', actor: 'none' },
				handler: stub_handler,
				description: 'Get items',
				input: literal(null),
				output: literal(null)
			}),
			define_route({
				method: 'POST',
				path: '/items',
				auth: { account: 'none', actor: 'none' },
				handler: stub_handler,
				description: 'Create item',
				input: literal(null),
				output: literal(null)
			})
		];
		// should not throw
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});
	});
});

describe('prefix_route_specs immutability', () => {
	test('does not mutate original specs', () => {
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: stub_handler,
				description: 'Test route',
				input: literal(null),
				output: literal(null)
			})
		];

		prefix_route_specs('/prefix', specs);
		assert.strictEqual(specs[0]!.path, '/test');
	});
});

describe('middleware_applies', () => {
	test('exact match', () => {
		assert.strictEqual(middleware_applies('/health', '/health'), true);
	});

	test('wildcard matches nested paths', () => {
		assert.strictEqual(middleware_applies('/api/*', '/api/test'), true);
		assert.strictEqual(middleware_applies('/api/*', '/api/deep/nested'), true);
	});

	test('wildcard matches base path', () => {
		assert.strictEqual(middleware_applies('/api/*', '/api'), true);
	});

	test('wildcard does not match unrelated paths', () => {
		assert.strictEqual(middleware_applies('/api/*', '/health'), false);
		assert.strictEqual(middleware_applies('/api/zap/*', '/api/account/login'), false);
	});

	test('non-matching paths', () => {
		assert.strictEqual(middleware_applies('/api', '/health'), false);
	});

	test('bare star matches everything', () => {
		assert.strictEqual(middleware_applies('*', '/anything'), true);
		assert.strictEqual(middleware_applies('*', '/api/deep/path'), true);
	});
});

describe('middleware_paths_overlap', () => {
	test('overlapping pairs, either order', () => {
		for (const [a, b] of [
			['/api/*', '/api/*'],
			['/api/*', '/api/account/*'],
			['/api/*', '/api/account/login'],
			['/api/*', '/api'],
			['/api/*', '/*'],
			['/api/*', '*'],
			['/health', '/health']
		] as const) {
			assert.strictEqual(middleware_paths_overlap(a, b), true, `${a} ${b}`);
			assert.strictEqual(middleware_paths_overlap(b, a), true, `${b} ${a}`);
		}
	});

	test('disjoint pairs, either order', () => {
		for (const [a, b] of [
			['/api/*', '/apix/*'],
			['/api/*', '/apis'],
			['/api/*', '/hooks/*'],
			['/api/*', '/'],
			['/health', '/healthz']
		] as const) {
			assert.strictEqual(middleware_paths_overlap(a, b), false, `${a} ${b}`);
			assert.strictEqual(middleware_paths_overlap(b, a), false, `${b} ${a}`);
		}
	});
});

describe('generate_app_surface', () => {
	test('includes all routes with correct middleware matching', () => {
		const middleware: Array<MiddlewareSpec> = [
			{ name: 'origin', path: '/api/*', handler: async (_c, next) => next() },
			{ name: 'session', path: '/api/*', handler: async (_c, next) => next() }
		];
		const routes: Array<RouteSpec> = [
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
				input: literal(null),
				output: literal(null)
			}),
			define_route({
				method: 'GET',
				path: '/api/protected',
				auth: { account: 'required', actor: 'none' },
				handler: stub_handler,
				description: 'Protected resource',
				input: literal(null),
				output: literal(null)
			})
		];

		const surface = generate_app_surface({ middleware_specs: middleware, route_specs: routes });

		assert.strictEqual(surface.middleware.length, 2);
		assert.strictEqual(surface.routes.length, 3);

		// Health route has no middleware
		assert.deepStrictEqual(surface.routes[0]!.applicable_middleware, []);
		assert.strictEqual(surface.routes[0]!.description, 'Health check');

		// API routes have both middleware
		assert.deepStrictEqual(surface.routes[1]!.applicable_middleware, ['origin', 'session']);
		assert.deepStrictEqual(surface.routes[2]!.applicable_middleware, ['origin', 'session']);
	});

	test('is JSON-serializable', () => {
		const middleware: Array<MiddlewareSpec> = [
			{ name: 'test', path: '/*', handler: async (_c, next) => next() }
		];
		const routes: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'required', actor: 'required', roles: ['admin'] },
				handler: stub_handler,
				description: 'Test route',
				input: literal(null),
				output: literal(null)
			})
		];

		const surface = generate_app_surface({ middleware_specs: middleware, route_specs: routes });
		const json = JSON.stringify(surface);
		const parsed = JSON.parse(json);
		assert.deepStrictEqual(parsed, surface);
	});

	test('description is always included in surface', () => {
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [
				define_route({
					method: 'GET',
					path: '/test',
					auth: { account: 'none', actor: 'none' },
					handler: stub_handler,
					description: 'Test endpoint',
					input: literal(null),
					output: literal(null)
				})
			]
		});

		assert.strictEqual(surface.routes[0]!.description, 'Test endpoint');
	});

	test('auth types are preserved', () => {
		const routes: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/a',
				auth: { account: 'none', actor: 'none' },
				handler: stub_handler,
				description: 'A',
				input: literal(null),
				output: literal(null)
			}),
			define_route({
				method: 'GET',
				path: '/b',
				auth: { account: 'required', actor: 'none' },
				handler: stub_handler,
				description: 'B',
				input: literal(null),
				output: literal(null)
			}),
			define_route({
				method: 'GET',
				path: '/c',
				auth: {
					account: 'required',
					actor: 'required',
					roles: ['keeper'],
					credential_types: ['daemon_token']
				},
				handler: stub_handler,
				description: 'C',
				input: literal(null),
				output: literal(null)
			})
		];

		const surface = generate_app_surface({ middleware_specs: [], route_specs: routes });
		assert.deepStrictEqual(surface.routes[0]!.auth, { account: 'none', actor: 'none' });
		assert.deepStrictEqual(surface.routes[1]!.auth, { account: 'required', actor: 'none' });
		assert.deepStrictEqual(surface.routes[2]!.auth, {
			account: 'required',
			actor: 'required',
			roles: ['keeper'],
			credential_types: ['daemon_token']
		});
	});

	test('without options defaults env and events to empty arrays', () => {
		const surface = generate_app_surface({ middleware_specs: [], route_specs: [] });
		assert.deepStrictEqual(surface.env, []);
		assert.deepStrictEqual(surface.events, []);
	});

	test('with env_schema includes env in surface', () => {
		const schema = object({
			PORT: meta(with_default(env_integer(), 4040), { description: 'Port' }),
			SECRET: meta(string, { description: 'A secret', sensitivity: 'secret' })
		});
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [],
			env_schema: schema
		});
		assert.ok(surface.env);
		assert.strictEqual(surface.env.length, 2);
		assert.strictEqual(surface.env[0]!.name, 'PORT');
		assert.strictEqual(surface.env[1]!.sensitivity, 'secret');
	});

	test('with event_specs includes events in surface', () => {
		const specs: Array<EventSpec> = [
			{
				method: 'run_created',
				params: object({ run_id: string }),
				description: 'A run was created',
				channel: 'runs'
			}
		];
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [],
			event_specs: specs
		});
		assert.ok(surface.events);
		assert.strictEqual(surface.events.length, 1);
		assert.strictEqual(surface.events[0]!.method, 'run_created');
		assert.strictEqual(surface.events[0]!.channel, 'runs');
	});

	test('empty event_specs produces empty events array', () => {
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [],
			event_specs: []
		});
		assert.deepStrictEqual(surface.events, []);
	});

	test('extended surface is JSON-serializable', () => {
		const env_schema = object({
			PORT: meta(with_default(env_integer(), 4040), { description: 'Port' })
		});
		const event_specs: Array<EventSpec> = [
			{
				method: 'test',
				params: object({ id: string }),
				description: 'Test event'
			}
		];
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [],
			env_schema,
			event_specs
		});
		const json = JSON.stringify(surface);
		const parsed = JSON.parse(json);
		assert.deepStrictEqual(parsed, surface);
	});

	test('auth none + no input has null error_schemas', () => {
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [
				define_route({
					method: 'GET',
					path: '/health',
					auth: { account: 'none', actor: 'none' },
					handler: stub_handler,
					description: 'Health',
					input: literal(null),
					output: literal(null)
				})
			]
		});
		assert.strictEqual(surface.routes[0]!.error_schemas, null);
	});

	test('authenticated route auto-derives 401 error schema', () => {
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [
				define_route({
					method: 'GET',
					path: '/protected',
					auth: { account: 'required', actor: 'none' },
					handler: stub_handler,
					description: 'Protected',
					input: literal(null),
					output: literal(null)
				})
			]
		});
		const errors = surface.routes[0]!.error_schemas;
		assert.ok(errors);
		assert.ok(errors['401']);
	});

	test('role route auto-derives 401 and 403 error schemas', () => {
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [
				define_route({
					method: 'POST',
					path: '/admin',
					auth: { account: 'required', actor: 'required', roles: ['admin'] },
					handler: stub_handler,
					description: 'Admin',
					input: literal(null),
					output: literal(null)
				})
			]
		});
		const errors = surface.routes[0]!.error_schemas;
		assert.ok(errors);
		assert.ok(errors['401']);
		assert.ok(errors['403']);
	});

	test('route with input auto-derives 400 error schema', () => {
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [
				define_route({
					method: 'POST',
					path: '/create',
					auth: { account: 'none', actor: 'none' },
					handler: stub_handler,
					description: 'Create',
					input: object({ name: string }),
					output: literal(null)
				})
			]
		});
		const errors = surface.routes[0]!.error_schemas;
		assert.ok(errors);
		assert.ok(errors['400']);
	});

	test('explicit errors union with the derived ones at the same status, replacing none', () => {
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [
				define_route({
					method: 'POST',
					path: '/login',
					auth: { account: 'required', actor: 'none' },
					handler: stub_handler,
					description: 'Login',
					input: object({ username: string }),
					output: literal(null),
					errors: [REST_INVALID_CREDENTIALS, rest_error(400, 'name_taken')]
				})
			]
		});
		const errors = surface.routes[0]!.error_schemas;
		assert.ok(errors);
		const codes = (status: string): Array<unknown> =>
			(errors[status] as { anyOf: Array<{ properties: { error: { const: unknown } } }> }).anyOf.map(
				(branch) => branch.properties.error.const
			);
		// the derived 400s first, then the route's own
		assert.deepStrictEqual(codes('400'), [
			'invalid_request_body',
			'invalid_json_body',
			'name_taken'
		]);
		// the derived 401 beside the route's own
		assert.deepStrictEqual(codes('401'), ['authentication_required', 'invalid_credentials']);
	});

	test('error_schemas are JSON-serializable', () => {
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs: [
				define_route({
					method: 'POST',
					path: '/test',
					auth: { account: 'required', actor: 'required', roles: ['admin'] },
					handler: stub_handler,
					description: 'Test',
					input: object({ x: number }),
					output: literal(null),
					errors: [REST_RATE_LIMIT_EXCEEDED]
				})
			]
		});
		const json = JSON.stringify(surface);
		const parsed = JSON.parse(json);
		assert.deepStrictEqual(parsed, surface);
	});
});

describe('input validation', () => {
	const create_input_app = () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'POST',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				description: 'content type test',
				input: object({ name: string }),
				output: object({ ok: literal(true) }),
				handler: async () => route_ok({ ok: true })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});
		return app;
	};

	test('rejects non-JSON content type on input route', async () => {
		const app = create_input_app();
		const res = await app.request('/test', {
			method: 'POST',
			headers: { 'Content-Type': 'text/plain' },
			body: 'not json'
		});
		assert.ok(res.status === 400 || res.status === 415, `expected 400 or 415, got ${res.status}`);
	});

	test('rejects application/x-www-form-urlencoded', async () => {
		const app = create_input_app();
		const res = await app.request('/test', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: 'name=test'
		});
		assert.ok(res.status < 500, `expected non-500, got ${res.status}`);
		assert.ok(
			res.status === 400 || res.status === 415,
			`expected 400 or 415 for form-urlencoded, got ${res.status}`
		);
	});

	test('rejects POST with no Content-Type header', async () => {
		const app = create_input_app();
		const res = await app.request('/test', {
			method: 'POST',
			body: JSON.stringify({ name: 'test' })
		});
		// without Content-Type, json() parsing may fail — should get 400 not 500
		assert.ok(res.status < 500, `expected non-500, got ${res.status}`);
	});

	test('accepts application/json with charset', async () => {
		const app = create_input_app();
		const res = await app.request('/test', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json; charset=utf-8' },
			body: JSON.stringify({ name: 'test' })
		});
		assert.strictEqual(res.status, 200, 'application/json with charset should be accepted');
	});

	test('rejects multipart/form-data', async () => {
		const app = create_input_app();
		const boundary = '----boundary123';
		const body = `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\ntest\r\n--${
			boundary
		}--`;
		const res = await app.request('/test', {
			method: 'POST',
			headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
			body
		});
		assert.ok(res.status < 500, `expected non-500, got ${res.status}`);
		assert.ok(
			res.status === 400 || res.status === 415,
			`expected 400 or 415 for multipart, got ${res.status}`
		);
	});
});

describe('identity-optional auth guard', () => {
	const apply = (spec: RouteSpec): void =>
		apply_route_specs(new Hono(), [spec], fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});
	const write = (method: 'POST' | 'PUT' | 'DELETE' | 'PATCH', auth: RouteSpec['auth']): RouteSpec =>
		define_route({
			method,
			path: '/write',
			auth,
			description: 'Write',
			input:
				auth.actor === 'none'
					? object({ name: string })
					: object({ name: string, acting: ActingActor }),
			output: object({ ok: boolean }),
			handler: () => route_ok({ ok: true })
		});

	for (const method of ['POST', 'PUT', 'DELETE', 'PATCH'] as const) {
		test(`a ${method} with it is refused at registration`, () => {
			assert.throws(
				() => apply(write(method, { account: 'optional', actor: 'optional' })),
				new RegExp(
					`^Route "${method} /write" pairs an identity-optional auth .* with a ${method} — an identity-optional route must be a GET, or an anonymous caller would reach the write`
				)
			);
		});
	}

	test('a GET with it is admitted', () => {
		apply(
			define_route({
				method: 'GET',
				path: '/read',
				auth: { account: 'optional', actor: 'optional' },
				description: 'Read',
				input: literal(null),
				query: object({ acting: ActingActor }),
				output: object({ ok: boolean }),
				handler: () => route_ok({ ok: true })
			})
		);
	});

	test('the anonymous write that resolves no actor is admitted', () => {
		apply(write('POST', { account: 'optional', actor: 'none' }));
	});

	test('a write that requires the account is admitted', () => {
		apply(write('POST', { account: 'required', actor: 'optional' }));
	});
});

describe('GET body validation guard', () => {
	test('GET route with non-null input is refused at registration', () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/items',
				auth: { account: 'none', actor: 'none' },
				description: 'List items',
				input: object({ limit: number }),
				output: object({ ok: boolean }),
				handler: () => route_ok({ ok: true })
			})
		];
		// a GET carries no body, so nothing would validate the input it declares
		assert.throws(
			() =>
				apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
					record_role_snapshot_refusal: null,
					inbound_budget: new InboundBytesBudget()
				}),
			/^Route "GET \/items": input is not `literal\(null\)` — a GET carries no body; declare its fields on `query`$/
		);
	});

	test('GET route with null input still works', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/health',
				auth: { account: 'none', actor: 'none' },
				description: 'Health',
				input: literal(null),
				output: object({ ok: boolean }),
				handler: () => route_ok({ ok: true })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/health');
		assert.strictEqual(res.status, 200);
	});

	test('POST route with non-null input still validates body', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'POST',
				path: '/create',
				auth: { account: 'none', actor: 'none' },
				description: 'Create',
				input: object({ name: string }),
				output: object({ ok: boolean }),
				handler: () => route_ok({ ok: true })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		// POST with invalid body — should get 400
		const res = await app.request('/create', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ wrong: 'field' })
		});
		assert.strictEqual(res.status, 400);
	});

	test('surface shows input_schema for GET route with non-null input', () => {
		const route = define_route({
			method: 'GET',
			path: '/items',
			auth: { account: 'none', actor: 'none' },
			description: 'List items',
			input: object({ limit: number }),
			output: object({ ok: boolean }),
			handler: () => route_ok({ ok: true })
		});

		const surface = generate_app_surface({ route_specs: [route], middleware_specs: [] });

		// a spec registration refuses still reaches a surface built from the specs
		// alone, which reads `r.input` directly — what `assert_mutation_routes_use_post` flags
		assert.ok(surface.routes[0]!.input_schema);
	});
});

describe('schema_to_surface', () => {
	test('is exported and converts object schemas', () => {
		const result = schema_to_surface(object({ name: string }));
		assert.ok(result);
		assert.strictEqual(typeof result, 'object');
	});

	test('returns null for null schemas', () => {
		const result = schema_to_surface(literal(null));
		assert.strictEqual(result, null);
	});
});

describe('events_to_surface', () => {
	test('converts specs with JSON Schema params', () => {
		const specs: Array<EventSpec> = [
			{
				method: 'thing_created',
				params: object({ id: string, name: string }),
				description: 'A thing was created',
				channel: 'things'
			}
		];
		const result = events_to_surface(specs);
		assert.strictEqual(result.length, 1);
		assert.strictEqual(result[0]!.method, 'thing_created');
		assert.strictEqual(result[0]!.description, 'A thing was created');
		assert.strictEqual(result[0]!.channel, 'things');
		assert.ok(result[0]!.params_schema);
	});

	test('handles empty array', () => {
		const result = events_to_surface([]);
		assert.deepStrictEqual(result, []);
	});

	test('normalizes missing channel to null', () => {
		const specs: Array<EventSpec> = [
			{
				method: 'test',
				params: literal(null),
				description: 'Test'
			}
		];
		const result = events_to_surface(specs);
		assert.strictEqual(result[0]!.channel, null);
	});
});

describe('error catch layer', () => {
	test('a failed pool checkout answers the flat 503, no message', async () => {
		expect_logged_error('database unavailable: DbCheckoutError');
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw new DbCheckoutError({
						cause: new Error('timeout exceeded when trying to connect')
					});
				},
				description: 'Test',
				input: literal(null),
				output: literal(null)
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test');
		assert.strictEqual(res.status, 503);
		assert.strictEqual(res.headers.get('content-type'), 'application/json');
		assert.strictEqual(await res.text(), '{"error":"service_unavailable"}');
	});

	test('a timed-out statement answers the flat 503, no message', async () => {
		expect_logged_error('database unavailable: ');
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw Object.assign(new Error('canceling statement due to statement timeout'), {
						code: '57014'
					});
				},
				description: 'Test',
				input: literal(null),
				output: literal(null)
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test');
		assert.strictEqual(res.status, 503);
		assert.strictEqual(res.headers.get('content-type'), 'application/json');
		assert.strictEqual(await res.text(), '{"error":"service_unavailable"}');
	});

	test('handler that throws ThrownJsonrpcError returns correct status and body', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw jsonrpc_errors.not_found('user');
				},
				description: 'Test',
				input: literal(null),
				output: literal(null)
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test');
		assert.strictEqual(res.status, 404);
		const body = await res.json();
		// REST flat shape: `error` is the reason name (from the JSON-RPC code),
		// `message` carries the human message from the throw site.
		assert.strictEqual(body.error, 'not_found');
		assert.strictEqual(body.message, 'user not found');
	});

	test('ThrownJsonrpcError with data flattens data under the response body', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'POST',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw new ThrownJsonrpcError(JSONRPC_ERROR_CODES.conflict, 'duplicate', {
						field: 'email'
					});
				},
				description: 'Test',
				input: literal(null),
				output: literal(null)
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' }
		});
		assert.strictEqual(res.status, 409);
		const body = await res.json();
		assert.strictEqual(body.error, 'conflict');
		assert.strictEqual(body.message, 'duplicate');
		// Non-`reason` data fields flatten alongside `error` / `message`.
		assert.strictEqual(body.field, 'email');
	});

	test('ThrownJsonrpcError without data omits extras from response', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw jsonrpc_errors.unauthenticated();
				},
				description: 'Test',
				input: literal(null),
				output: literal(null)
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test');
		assert.strictEqual(res.status, 401);
		const body = await res.json();
		assert.strictEqual(body.error, 'unauthenticated');
		// Default message equals the reason name, so the catch layer
		// suppresses the redundant `message` field for the simple case.
		assert.strictEqual(body.message, undefined);
		// No data → no extras besides `error`.
		assert.deepStrictEqual(Object.keys(body), ['error']);
	});

	test('data.reason overrides the code-derived reason on the REST body', async () => {
		// Consumers that throw with a domain-specific reason
		// (`{reason: ERROR_ROLE_GRANT_OFFER_TERMINAL}` etc.) should see that string
		// land on `body.error` instead of the generic JSON-RPC name.
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'POST',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw jsonrpc_errors.conflict('offer already terminal', {
						reason: 'role_grant_offer_terminal',
						offer_id: 'offer-1'
					});
				},
				description: 'Test',
				input: literal(null),
				output: literal(null)
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' }
		});
		assert.strictEqual(res.status, 409);
		const body = await res.json();
		assert.strictEqual(body.error, 'role_grant_offer_terminal');
		assert.strictEqual(body.message, 'offer already terminal');
		assert.strictEqual(body.offer_id, 'offer-1');
		// `reason` is consumed into `error` and not duplicated.
		assert.strictEqual(body.reason, undefined);
	});

	test('a ThrownJsonrpcError from a second fuz_app copy maps by its brand', async () => {
		// two resolved copies of fuz_app in one process: the handler's error is
		// another class, so `instanceof` would miss it and answer 500
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'POST',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw new SecondCopyThrownJsonrpcError(JSONRPC_ERROR_CODES.conflict, 'taken', {
						reason: 'name_taken',
						name: 'x'
					});
				},
				description: 'Test',
				input: literal(null),
				output: literal(null)
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' }
		});
		assert.strictEqual(res.status, 409);
		assert.deepStrictEqual(await res.json(), { error: 'name_taken', name: 'x', message: 'taken' });
	});

	test('a foreign error class carrying a JSON-RPC code is an internal error', async () => {
		expect_logged_error('Unhandled handler error Error: bad');
		// another library's RPC error (MCP, viem): its code, message, and data
		// are no part of fuz_app's wire contract
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw new ForeignRpcError(JSONRPC_ERROR_CODES.invalid_params, 'bad', {
						reason: 'leaked_reason'
					});
				},
				description: 'Test',
				input: literal(null),
				output: literal(null)
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test');
		assert.strictEqual(res.status, 500);
		// DEV is true in vitest — the message rides along, the foreign data never
		assert.deepStrictEqual(await res.json(), { error: 'internal_error', message: 'bad' });
	});

	test('an Error whose numeric code is not a JSON-RPC one is an internal error', async () => {
		expect_logged_error('Unhandled handler error');
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw new DOMException('The operation was aborted.', 'AbortError');
				},
				description: 'Test',
				input: literal(null),
				output: literal(null)
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test');
		assert.strictEqual(res.status, 500);
		assert.strictEqual((await res.json()).error, 'internal_error');
	});

	test('generic Error maps to internal_error 500 with message in DEV', async () => {
		expect_logged_error('Unhandled handler error Error: something broke');
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => {
					throw new Error('something broke');
				},
				description: 'Test',
				input: literal(null),
				output: literal(null)
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test');
		assert.strictEqual(res.status, 500);
		const body = await res.json();
		assert.strictEqual(body.error, 'internal_error');
		// DEV is true in test environment — error message is included
		assert.strictEqual(body.message, 'something broke');
	});

	test('handler that returns normally is unaffected by catch layer', async () => {
		const app = new Hono();
		const specs: Array<RouteSpec> = [
			define_route({
				method: 'GET',
				path: '/test',
				auth: { account: 'none', actor: 'none' },
				handler: () => route_ok({ ok: true }),
				description: 'Test',
				input: literal(null),
				output: object({ ok: literal(true) })
			})
		];
		apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});

		const res = await app.request('/test');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.ok, true);
	});

	test('maps various error codes to correct HTTP statuses', async () => {
		const cases: Array<{ name: string; error: ThrownJsonrpcError; expected_status: number }> = [
			{ name: 'forbidden', error: jsonrpc_errors.forbidden(), expected_status: 403 },
			{ name: 'rate_limited', error: jsonrpc_errors.rate_limited(), expected_status: 429 },
			{
				name: 'service_unavailable',
				error: jsonrpc_errors.service_unavailable(),
				expected_status: 503
			},
			{ name: 'timeout', error: jsonrpc_errors.timeout(), expected_status: 504 },
			{
				name: 'validation_error',
				error: jsonrpc_errors.validation_error(),
				expected_status: 422
			},
			{
				name: 'invalid_params',
				error: jsonrpc_errors.invalid_params(),
				expected_status: 400
			}
		];

		for (const { name, error, expected_status } of cases) {
			const app = new Hono();
			const specs: Array<RouteSpec> = [
				define_route({
					method: 'GET',
					path: '/test',
					auth: { account: 'none', actor: 'none' },
					handler: () => {
						throw error;
					},
					description: 'Test',
					input: literal(null),
					output: literal(null)
				})
			];
			apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
				record_role_snapshot_refusal: null,
				inbound_budget: new InboundBytesBudget()
			});

			const res = await app.request('/test');
			assert.strictEqual(res.status, expected_status, `${name} should return ${expected_status}`);
		}
	});

	test('a thrown rate_limited answers Retry-After from its retry_after, as RPC does', async () => {
		const cases: Array<{ name: string; error: unknown; expected: string | null }> = [
			{
				name: 'fractional seconds round up',
				error: jsonrpc_errors.rate_limited('rate limited', { retry_after: 41.2 }),
				expected: '42'
			},
			{
				name: 'a second fuz_app copy',
				error: new SecondCopyThrownJsonrpcError(-32006, 'rate limited', { retry_after: 7 }),
				expected: '7'
			},
			{ name: 'no retry_after', error: jsonrpc_errors.rate_limited(), expected: null },
			{
				name: 'another code carrying retry_after',
				error: jsonrpc_errors.forbidden('no', { retry_after: 7 }),
				expected: null
			}
		];

		for (const { name, error, expected } of cases) {
			const app = new Hono();
			const specs: Array<RouteSpec> = [
				define_route({
					method: 'GET',
					path: '/test',
					auth: { account: 'none', actor: 'none' },
					handler: () => {
						throw error;
					},
					description: 'Test',
					input: literal(null),
					output: literal(null)
				})
			];
			apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
				record_role_snapshot_refusal: null,
				inbound_budget: new InboundBytesBudget()
			});

			const res = await app.request('/test');
			assert.strictEqual(res.headers.get('Retry-After'), expected, name);
		}
	});
});

describe('apply_route_specs content type', () => {
	// a spec as data, its handler unchecked against it
	const post_route = (overrides: Partial<RouteSpec> = {}): RouteSpec =>
		({
			method: 'POST',
			path: '/test',
			auth: { account: 'none', actor: 'none' },
			handler: () => route_ok({ ok: true }),
			description: 'Test route',
			input: literal(null),
			output: object({ ok: boolean }),
			...overrides
		}) as RouteSpec;

	test('a POST requires application/json, bodyless or not', async () => {
		const app = new Hono();
		apply_route_specs(app, [post_route()], fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});
		const typed_or_not: Array<Record<string, string>> = [
			{},
			{ 'content-type': 'application/octet-stream' }
		];
		for (const headers of typed_or_not) {
			const res = await app.request('/test', { method: 'POST', headers });
			assert.strictEqual(res.status, 415);
			assert.deepStrictEqual(await res.json(), { error: 'unsupported_content_type' });
		}
		const res = await app.request('/test', {
			method: 'POST',
			headers: { 'content-type': 'application/json; charset=utf-8' }
		});
		assert.strictEqual(res.status, 200);
	});

	test('the content type is checked before auth', async () => {
		const app = new Hono();
		apply_route_specs(
			app,
			[post_route({ auth: { account: 'required', actor: 'none' } })],
			fuz_auth_guard_resolver,
			log,
			db,
			{ record_role_snapshot_refusal: null, inbound_budget: new InboundBytesBudget() }
		);
		const res = await app.request('/test', { method: 'POST' });
		assert.strictEqual(res.status, 415);
	});

	test('a raw_body POST takes any type', async () => {
		const app = new Hono();
		apply_route_specs(app, [post_route({ raw_body: true })], fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});
		const res = await app.request('/test', {
			method: 'POST',
			headers: { 'content-type': 'application/octet-stream' },
			body: new Uint8Array([1, 2, 3])
		});
		assert.strictEqual(res.status, 200);
	});

	test('a raw_body POST refuses what a browser sends without a preflight', async () => {
		const app = new Hono();
		apply_route_specs(app, [post_route({ raw_body: true })], fuz_auth_guard_resolver, log, db, {
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget()
		});
		for (const content_type of [undefined, 'text/plain', 'multipart/form-data; boundary=x']) {
			const res = await app.request('/test', {
				method: 'POST',
				headers: content_type ? { 'content-type': content_type } : {},
				body: new Uint8Array([1, 2, 3])
			});
			assert.strictEqual(res.status, 415, String(content_type));
		}
	});

	test('other methods are not checked', async () => {
		const app = new Hono();
		apply_route_specs(
			app,
			[post_route({ method: 'PUT' }), post_route({ method: 'DELETE' })],
			fuz_auth_guard_resolver,
			log,
			db,
			{ record_role_snapshot_refusal: null, inbound_budget: new InboundBytesBudget() }
		);
		for (const method of ['PUT', 'DELETE']) {
			const res = await app.request('/test', { method });
			assert.strictEqual(res.status, 200, method);
		}
	});

	test('the derived error schemas declare 415 on POSTs only', () => {
		const surface = generate_app_surface({
			route_specs: [
				post_route(),
				post_route({ path: '/raw', raw_body: true }),
				post_route({ method: 'PUT', path: '/put' })
			],
			middleware_specs: []
		});
		const errors_of = (path: string) => surface.routes.find((r) => r.path === path)?.error_schemas;
		assert.property(errors_of('/test'), '415');
		assert.property(errors_of('/raw'), '415');
		assert.notProperty(errors_of('/put') ?? {}, '415');
	});
});
