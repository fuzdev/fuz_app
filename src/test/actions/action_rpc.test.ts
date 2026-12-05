/**
 * Tests for action_rpc.ts — single JSON-RPC 2.0 endpoint.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { Hono } from 'hono';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import {
	array,
	literal,
	loose_object,
	nullable,
	number,
	object,
	optional,
	string,
	void as fuz_void,
	type AnySchema
} from '@fuzdev/fuz_schema/schema.ts';
import { meta } from '@fuzdev/fuz_schema/meta.ts';

import { create_rpc_endpoint, RPC_GET_CACHE_CONTROL } from '#lib/actions/action_rpc.ts';
import {
	noop_notification_sender,
	type NotificationSender
} from '#lib/actions/notification_sender.ts';
import {
	build_role_grant_revoked_notification,
	ROLE_GRANT_REVOKED_NOTIFICATION_METHOD
} from '#lib/auth/role_grant_offer_notifications.ts';
import { create_jsonrpc_notification } from '#lib/http/jsonrpc_helpers.ts';
import type { RpcAction } from '#lib/actions/action_types.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { apply_route_specs } from '#lib/http/route_spec.ts';
import { fuz_auth_guard_resolver } from '#lib/auth/auth_guard_resolver.ts';
import { generate_app_surface } from '#lib/http/surface.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import { REQUEST_CONTEXT_KEY } from '#lib/auth/request_context.ts';
import {
	RESOLVED_AUTH_KEY,
	TEST_CONTEXT_PRESET,
	TEST_CONTEXT_PRESET_KEY
} from '#lib/hono_context.ts';
import { create_test_resolved_auth } from '#lib/testing/resolved_auth.ts';
import type { BuiltinCredentialType } from '#lib/auth/credential_type_schema.ts';
import { create_test_actor, create_test_context } from '#lib/testing/entities.ts';
import { jsonrpc_errors, JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { token_scope_methods, type TokenScope } from '#lib/auth/token_scope.ts';
import {
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_INSUFFICIENT_PERMISSIONS,
	ERROR_PARAMS_PROTO_KEY,
	ERROR_TOKEN_SCOPE_REQUIRED
} from '#lib/http/error_schemas.ts';
import { RateLimiter } from '#lib/rate_limiter.ts';
import { assert_rate_limit_retry_after_header } from '#lib/testing/integration_helpers.ts';
import { ActingActor, create_uuid, type Uuid } from '#lib/primitive_schemas.ts';

import {
	ForeignRpcError,
	SecondCopyThrownJsonrpcError
} from '../http/thrown_jsonrpc_error_helpers.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';

const log = new Logger('test', { level: 'off' });
const db = create_stub_db();

const create_post_spec = (): RequestResponseActionSpec => ({
	method: 'thing_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: true,
	input: object({ name: string }),
	output: object({ id: string }),
	async: true,
	description: 'Create a thing'
});

const create_get_spec = (): RequestResponseActionSpec => ({
	method: 'thing_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: fuz_void,
	output: object({ items: array(string) }),
	async: true,
	description: 'List things'
});

const create_get_with_input_spec = (): RequestResponseActionSpec => ({
	method: 'thing_search',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: object({ query: string, limit: number }),
	output: object({ results: array(string) }),
	async: true,
	description: 'Search things'
});

const create_meta_spec = (): RequestResponseActionSpec => ({
	method: 'thing_with_meta',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: true,
	input: object({
		name: string,
		_meta: optional(loose_object({ progressToken: optional(string) }))
	}),
	output: object({ ok: literal(true) }),
	async: true,
	description: 'Action with _meta in input schema'
});

/** JSON-RPC request helper. */
const rpc_request = (method: string, params?: unknown, id: string | number = '1') =>
	JSON.stringify({ jsonrpc: '2.0', method, params, id });

/** Create a Hono app with the RPC endpoint mounted. */
const create_test_app = (
	actions: Array<RpcAction>,
	{
		auth_context,
		credential_type,
		token_scope,
		action_ip_rate_limiter,
		action_account_rate_limiter,
		action_mutation_rate_limiter,
		action_method_rate_limiters,
		notification_sender,
		endpoint_log
	}: {
		auth_context?: ReturnType<typeof create_test_context>;
		credential_type?: BuiltinCredentialType;
		token_scope?: TokenScope;
		action_ip_rate_limiter?: RateLimiter;
		action_account_rate_limiter?: RateLimiter;
		action_mutation_rate_limiter?: RateLimiter;
		action_method_rate_limiters?: ReadonlyMap<string, RateLimiter>;
		notification_sender?: NotificationSender;
		endpoint_log?: Logger;
	} = {}
): Hono => {
	const app = new Hono();
	if (auth_context) {
		app.use('/*', async (c, next) => {
			// a scope belongs to an API token alone
			(c as any).set(
				RESOLVED_AUTH_KEY,
				create_test_resolved_auth({
					credential_type: token_scope ? 'api_token' : (credential_type ?? 'session'),
					account: auth_context.account,
					scope: token_scope
				})
			);
			(c as any).set(REQUEST_CONTEXT_KEY, auth_context);
			(c as any).set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET);
			await next();
		});
	}
	const route_specs = create_rpc_endpoint({
		record_role_snapshot_refusal: null,
		notification_sender: notification_sender ?? noop_notification_sender,
		path: '/api/rpc',
		actions,
		log: endpoint_log ?? log,
		action_ip_rate_limiter: action_ip_rate_limiter ?? null,
		action_account_rate_limiter: action_account_rate_limiter ?? null,
		action_mutation_rate_limiter: action_mutation_rate_limiter ?? null,
		action_method_rate_limiters: action_method_rate_limiters ?? new Map()
	});
	apply_route_specs(app, route_specs, fuz_auth_guard_resolver, log, db, {
		record_role_snapshot_refusal: null,
		inbound_budget: new InboundBytesBudget()
	});
	return app;
};

describe('create_rpc_endpoint', () => {
	test('returns two route specs (POST + GET) on same path', () => {
		const specs = create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/api/rpc',
			actions: [{ spec: create_post_spec(), handler: () => ({}) }],
			log
		});
		assert.strictEqual(specs.length, 2);
		assert.strictEqual(specs[0]!.method, 'POST');
		assert.strictEqual(specs[0]!.path, '/api/rpc');
		assert.strictEqual(specs[1]!.method, 'GET');
		assert.strictEqual(specs[1]!.path, '/api/rpc');
	});

	test('both specs have auth none and transaction false', () => {
		const specs = create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/api/rpc',
			actions: [{ spec: create_post_spec(), handler: () => ({}) }],
			log
		});
		assert.deepStrictEqual(specs[0]!.auth, { account: 'none', actor: 'none' });
		assert.deepStrictEqual(specs[1]!.auth, { account: 'none', actor: 'none' });
		assert.strictEqual(specs[0]!.transaction, false);
		assert.strictEqual(specs[1]!.transaction, false);
	});

	test('throws on duplicate method names', () => {
		assert.throws(
			() =>
				create_rpc_endpoint({
					record_role_snapshot_refusal: null,
					notification_sender: noop_notification_sender,
					action_ip_rate_limiter: null,
					action_account_rate_limiter: null,
					action_mutation_rate_limiter: null,
					action_method_rate_limiters: new Map(),
					path: '/api/rpc',
					actions: [
						{ spec: create_post_spec(), handler: () => ({}) },
						{ spec: create_post_spec(), handler: () => ({}) }
					],
					log
				}),
			/Duplicate RPC action method/
		);
	});

	test('throws on a void output spec (a response always carries a result)', () => {
		for (const output of [fuz_void, meta(fuz_void, { description: 'nothing' })]) {
			const spec: RequestResponseActionSpec = {
				method: 'thing_fuz_void_output',
				kind: 'request_response',
				initiator: 'frontend',
				auth: { account: 'none', actor: 'none' },
				side_effects: true,
				input: fuz_void,
				output,
				async: true,
				description: 'Void-output action'
			};
			assert.throws(
				() =>
					create_rpc_endpoint({
						record_role_snapshot_refusal: null,
						notification_sender: noop_notification_sender,
						action_ip_rate_limiter: null,
						action_account_rate_limiter: null,
						action_mutation_rate_limiter: null,
						action_method_rate_limiters: new Map(),
						path: '/api/rpc',
						actions: [{ spec, handler: () => undefined }],
						log
					}),
				/RPC action "thing_fuz_void_output".*void schema for output/s
			);
		}
	});

	test('throws on a literal(null) input spec (JSON-RPC 2.0 forbids `params: null`)', () => {
		const spec: RequestResponseActionSpec = {
			method: 'thing_fuz_null_input',
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'none', actor: 'none' },
			side_effects: false,
			input: literal(null),
			output: object({ ok: literal(true) }),
			async: true,
			description: 'Null-input action'
		};
		assert.throws(
			() =>
				create_rpc_endpoint({
					record_role_snapshot_refusal: null,
					notification_sender: noop_notification_sender,
					action_ip_rate_limiter: null,
					action_account_rate_limiter: null,
					action_mutation_rate_limiter: null,
					action_method_rate_limiters: new Map(),
					path: '/api/rpc',
					actions: [{ spec, handler: () => ({ ok: true as const }) }],
					log
				}),
			/RPC action "thing_fuz_null_input".*null schema for input/s
		);
	});

	test('accepts a void input', () => {
		const spec: RequestResponseActionSpec = {
			method: 'thing_fuz_void_input',
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'none', actor: 'none' },
			side_effects: false,
			input: fuz_void,
			output: object({ ok: literal(true) }),
			async: true,
			description: 'Void-input action'
		};
		const specs = create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/api/rpc',
			actions: [{ spec, handler: () => ({ ok: true as const }) }],
			log
		});
		assert.strictEqual(specs.length, 2);
	});

	test('description includes method count', () => {
		const specs = create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/api/rpc',
			actions: [
				{ spec: create_post_spec(), handler: () => ({}) },
				{ spec: create_get_spec(), handler: () => ({}) }
			],
			log
		});
		assert.ok(specs[0]!.description.includes('2 methods'));
	});
});

describe('POST dispatcher', () => {
	test('dispatches valid request and returns JSON-RPC response', async () => {
		const app = create_test_app(
			[
				{
					spec: create_post_spec(),
					handler: (input: any) => ({ id: `created-${input.name}` })
				}
			],
			{ auth_context: create_test_context() }
		);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_create', { name: 'test' })
		});
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.jsonrpc, '2.0');
		assert.strictEqual(body.id, '1');
		assert.strictEqual(body.result.id, 'created-test');
	});

	/**
	 * A dispatched result and a dispatched error are written as text by
	 * `serialize_action_result`, not by `c.json`; the content type must stay
	 * the one `c.json` writes on every other response of the endpoint.
	 */
	test('a dispatched response carries the JSON content type', async () => {
		const app = create_test_app([
			{
				spec: create_post_spec(),
				handler: (input: any) => ({ id: `created-${input.name}` })
			}
		]);
		const ok_app = create_test_app(
			[{ spec: create_post_spec(), handler: (input: any) => ({ id: `created-${input.name}` }) }],
			{ auth_context: create_test_context() }
		);
		const post = (target: Hono) =>
			target.request('/api/rpc', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: rpc_request('thing_create', { name: 'test' })
			});
		const ok = await post(ok_app);
		assert.strictEqual(ok.status, 200);
		assert.strictEqual(ok.headers.get('content-type'), 'application/json');
		const refused = await post(app);
		assert.strictEqual(refused.status, 401);
		assert.strictEqual(refused.headers.get('content-type'), 'application/json');
	});

	test('returns parse_error for invalid JSON body', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: 'not-json'
		});
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.parse_error);
	});

	test('returns invalid_request for malformed envelope', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ method: 'thing_list' }) // missing jsonrpc and id
		});
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	test('a non-object body is invalid_request with id: null', async () => {
		// A scalar body carries no id to echo. Reading it as its own id would
		// answer `id: 5` to `POST 5`; the Rust twin's `classify` answers
		// `id: null` for any non-object body.
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		for (const raw of ['5', '"thing_list"', 'true']) {
			const res = await app.request('/api/rpc', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: raw
			});
			assert.strictEqual(res.status, 400, raw);
			const body = await res.json();
			assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_request, raw);
			assert.strictEqual(body.id, null, raw);
		}
	});

	test('returns method_not_found for unknown method', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('nonexistent')
		});
		assert.strictEqual(res.status, 404);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.method_not_found);
		assert.ok(body.error.message.includes('nonexistent'));
	});

	test('returns unauthenticated for auth-required action without context', async () => {
		const app = create_test_app([{ spec: create_post_spec(), handler: () => ({ id: '1' }) }]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_create', { name: 'test' })
		});
		assert.strictEqual(res.status, 401);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.unauthenticated);
		// The pre-authorization 401 carries `data.reason` (symmetric with the 403
		// gates) so callers can assert reason, not just status.
		assert.strictEqual(body.error.data.reason, ERROR_AUTHENTICATION_REQUIRED);
	});

	test('the __proto__ refusal waits on the authority gates', async () => {
		// a caller the gates refuse learns nothing about the params, the
		// proto walk included
		const app = create_test_app([{ spec: create_post_spec(), handler: () => ({ id: '1' }) }]);
		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{"jsonrpc":"2.0","id":"1","method":"thing_create","params":{"name":"x","__proto__":{}}}'
		});
		assert.strictEqual(res.status, 401);
		const body = await res.json();
		assert.strictEqual(body.error.data.reason, ERROR_AUTHENTICATION_REQUIRED);
	});

	test('returns forbidden for role-gated action without role', async () => {
		const admin_spec: RequestResponseActionSpec = {
			...create_post_spec(),
			method: 'admin_action',
			auth: { account: 'required', actor: 'required', roles: ['admin'] },
			input: object({ name: string, acting: ActingActor })
		};
		const app = create_test_app(
			[{ spec: admin_spec, handler: () => ({ id: '1' }) }],
			{ auth_context: create_test_context() } // no admin role
		);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('admin_action', { name: 'test' })
		});
		assert.strictEqual(res.status, 403);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.forbidden);
	});

	/**
	 * The role gate is the *last* authority gate, so it is the one that pins
	 * the whole 401 → authz → 403 → 429 → 400 order: if validation had stayed ahead
	 * of it, malformed params would answer `invalid_params` here and describe
	 * the method's input shape to a caller who may never call it. The
	 * credential and scope gates are covered by their own siblings; this is
	 * the tightest case.
	 */
	test('the role gate precedes input validation', async () => {
		const admin_spec: RequestResponseActionSpec = {
			...create_post_spec(),
			method: 'admin_action',
			auth: { account: 'required', actor: 'required', roles: ['admin'] },
			input: object({ name: string, acting: ActingActor })
		};
		const app = create_test_app(
			[{ spec: admin_spec, handler: () => ({ id: '1' }) }],
			{ auth_context: create_test_context() } // no admin role
		);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('admin_action', { name: 123 }) // `name` should be a string
		});
		assert.strictEqual(res.status, 403);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.forbidden);
		assert.strictEqual(body.error.data.reason, ERROR_INSUFFICIENT_PERMISSIONS);
	});

	test('the role gate precedes the __proto__ refusal', async () => {
		const admin_spec: RequestResponseActionSpec = {
			...create_post_spec(),
			method: 'admin_action',
			auth: { account: 'required', actor: 'required', roles: ['admin'] },
			input: object({ name: string, acting: ActingActor })
		};
		const app = create_test_app(
			[{ spec: admin_spec, handler: () => ({ id: '1' }) }],
			{ auth_context: create_test_context() } // no admin role
		);
		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{"jsonrpc":"2.0","id":"1","method":"admin_action","params":{"name":"x","__proto__":{}}}'
		});
		assert.strictEqual(res.status, 403);
		const body = await res.json();
		assert.strictEqual(body.error.data.reason, ERROR_INSUFFICIENT_PERMISSIONS);
	});

	/**
	 * Same pin for the per-method scope gate, which sits between the
	 * credential and role gates. A narrowed token calling a method it doesn't
	 * name hears `token_scope_required` whatever it sent — the RPC twin of
	 * `require_token_scope` on the non-RPC surfaces.
	 */
	test('the token-scope gate precedes input validation', async () => {
		const app = create_test_app([{ spec: create_post_spec(), handler: () => ({ id: '1' }) }], {
			auth_context: create_test_context(),
			credential_type: 'api_token',
			token_scope: token_scope_methods(['thing_list'])
		});

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_create', { name: 123 }) // `name` should be a string
		});
		assert.strictEqual(res.status, 403);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.forbidden);
		assert.strictEqual(body.error.data.reason, ERROR_TOKEN_SCOPE_REQUIRED);
	});

	test('returns invalid_params for schema-invalid params', async () => {
		const app = create_test_app([{ spec: create_post_spec(), handler: () => ({ id: '1' }) }], {
			auth_context: create_test_context()
		});

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_create', { name: 123 }) // name should be string
		});
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_params);
		assert.ok(body.error.data.issues);
	});

	test('handler receives ActionContext with auth', async () => {
		let received_auth: unknown;
		const test_ctx = create_test_context();
		const app = create_test_app(
			[
				{
					spec: create_post_spec(),
					handler: (_input, ctx) => {
						received_auth = ctx.auth;
						return { id: '1' };
					}
				}
			],
			{ auth_context: test_ctx }
		);

		await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_create', { name: 'test' })
		});
		assert.strictEqual(received_auth, test_ctx);
	});

	test('handler receives null auth for public actions', async () => {
		let received_auth: unknown = 'sentinel';
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: (_input, ctx) => {
					received_auth = ctx.auth;
					return { items: [] };
				}
			}
		]);

		await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(received_auth, null);
	});

	test('an own __proto__ params key is refused on a void and a strict input, POST and GET alike', async () => {
		// the classifier hands on the body as parsed, so the key reaches the
		// input schema — a rebuilt copy dropped it, reading `{"__proto__": …}`
		// as `{}` on POST while GET, which parses `params` itself, refused it
		let called = 0;
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => {
					called++;
					return { items: [] };
				}
			},
			{
				spec: create_get_with_input_spec(),
				handler: () => {
					called++;
					return { results: [] };
				}
			}
		]);
		const proto = '{"__proto__":{"x":1}}';
		const strict = '{"query":"q","limit":1,"__proto__":{"x":1}}';
		const responses = [
			await app.request('/api/rpc', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: `{"jsonrpc":"2.0","id":"1","method":"thing_list","params":${proto}}`
			}),
			await app.request('/api/rpc', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: `{"jsonrpc":"2.0","id":"1","method":"thing_search","params":${strict}}`
			}),
			await app.request(`/api/rpc?method=thing_list&id=1&params=${encodeURIComponent(proto)}`),
			await app.request(`/api/rpc?method=thing_search&id=1&params=${encodeURIComponent(strict)}`)
		];
		for (const [i, res] of responses.entries()) {
			const body = await res.json();
			assert.strictEqual(res.status, 400, `${i}: ${JSON.stringify(body)}`);
			assert.strictEqual(
				body.error.code,
				JSONRPC_ERROR_CODES.invalid_params,
				`${i}: ${JSON.stringify(body)}`
			);
			assert.deepStrictEqual(body.error.data, { reason: ERROR_PARAMS_PROTO_KEY }, `${i}`);
		}
		assert.strictEqual(called, 0);
	});

	test('void input schemas accept missing params', async () => {
		let received_input: unknown = 'sentinel';
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: (input) => {
					received_input = input;
					return { items: [] };
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 200);
		assert.strictEqual(received_input, undefined);
	});

	test('void input schemas read params: {} as the no-arg call', async () => {
		// an empty by-name structure carries no parameters, and published
		// WebSocket clients send `{}` for a parameterless call
		let received_input: unknown = 'sentinel';
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: (input) => {
					received_input = input;
					return { items: [] };
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list', {})
		});
		assert.strictEqual(res.status, 200);
		assert.strictEqual(received_input, undefined);
	});

	test('void input schemas reject a declared key with invalid_params', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list', { nope: 1 })
		});
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_params);
	});

	test('void input schemas reject literal "params": null with invalid_request', async () => {
		// Regression for the production bug a hand-rolled consumer client hit:
		// JSON-RPC 2.0 §4.2 forbids `params: null` (must be omitted or a
		// Structured value). The envelope schema rejects null params before
		// the dispatcher's input validation ever runs, so the failure lands
		// on `invalid_request`, not `invalid_params` — different error code
		// from `params: {}` against the same void-input method.
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', method: 'thing_list', params: null, id: '1' })
		});
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	test('object input schemas treat missing params as empty object', async () => {
		// Mirrors audit_log_list / audit_log_role_grant_history shape: a strict object
		// with every field nullish. Callers that don't pass `params` on the
		// envelope must not trip schema validation — the handler gets `{}`.
		let received_input: unknown = 'sentinel';
		const all_optional_spec: RequestResponseActionSpec = {
			method: 'thing_all_optional',
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'none', actor: 'none' },
			side_effects: false,
			input: object({ foo: optional(nullable(string)) }),
			output: object({ ok: literal(true) }),
			async: true,
			description: 'All-optional object input'
		};
		const app = create_test_app([
			{
				spec: all_optional_spec,
				handler: (input) => {
					received_input = input;
					return { ok: true as const };
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_all_optional')
		});
		assert.strictEqual(res.status, 200);
		assert.deepStrictEqual(received_input, {});
	});

	test('ThrownJsonrpcError caught and formatted as JSON-RPC error', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => {
					throw jsonrpc_errors.not_found('thing');
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 404);
		const body = await res.json();
		assert.strictEqual(body.jsonrpc, '2.0');
		assert.strictEqual(body.id, '1');
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.not_found);
		assert.strictEqual(body.error.message, 'thing not found');
	});

	test('preserves request id in error responses', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('nonexistent', undefined, 'my-id-42')
		});
		const body = await res.json();
		assert.strictEqual(body.id, 'my-id-42');
	});

	test('salvages id from invalid envelope', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			// has id but missing required jsonrpc field
			body: JSON.stringify({ id: 'salvage-me', method: 'thing_list' })
		});
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.id, 'salvage-me');
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	test('rejects batch (array) requests', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify([{ jsonrpc: '2.0', id: '1', method: 'thing_list' }])
		});
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_request);
		assert.strictEqual(body.id, null); // array has no extractable id
	});

	test('unhandled error returns 500 with JSON-RPC format', async () => {
		expect_logged_error('unhandled action handler error: thing_list Error: unexpected kaboom');
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => {
					throw new Error('unexpected kaboom');
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 500);
		const body = await res.json();
		assert.strictEqual(body.jsonrpc, '2.0');
		assert.strictEqual(body.id, '1');
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.internal_error);
	});

	// a numeric `code` alone is not a JSON-RPC error: a DOMException carries one
	for (const [label, thrown] of [
		['a DOMException', () => new DOMException('The operation was aborted.', 'AbortError')],
		[
			'an Error with a non-JSON-RPC numeric code',
			() => Object.assign(new Error('x'), { code: 42 })
		],
		[
			'an Error with a fractional code in the server range',
			() => Object.assign(new Error('x'), { code: -32000.5 })
		]
	] as const) {
		test(`${label} is an internal error, not its own code`, async () => {
			expect_logged_error('unhandled action handler error: thing_list');
			const app = create_test_app([
				{
					spec: create_get_spec(),
					handler: () => {
						throw thrown();
					}
				}
			]);

			const res = await app.request('/api/rpc', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: rpc_request('thing_list')
			});
			assert.strictEqual(res.status, 500);
			const body = await res.json();
			assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.internal_error);
		});
	}

	test('a foreign error class carrying a JSON-RPC code is an internal error, its data dropped', async () => {
		expect_logged_error('unhandled action handler error: thing_list Error: bad');
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => {
					throw new ForeignRpcError(JSONRPC_ERROR_CODES.invalid_params, 'bad', {
						secret: 'hunter2'
					});
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 500);
		const text = await res.text();
		assert.notInclude(text, 'hunter2');
		const body = JSON.parse(text);
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.internal_error);
		assert.isUndefined(body.error.data);
	});

	test('a ThrownJsonrpcError from a second fuz_app copy keeps its code and data', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => {
					throw new SecondCopyThrownJsonrpcError(JSONRPC_ERROR_CODES.conflict, 'taken', {
						reason: 'name_taken'
					});
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 409);
		const body = await res.json();
		assert.deepStrictEqual(body.error, {
			code: JSONRPC_ERROR_CODES.conflict,
			message: 'taken',
			data: { reason: 'name_taken' }
		});
	});

	test('dispatches side_effects:false action via POST', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => ({ items: ['a'] })
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.deepStrictEqual(body.result.items, ['a']);
	});

	test('returns forbidden for keeper action without keeper role', async () => {
		const keeper_spec: RequestResponseActionSpec = {
			...create_post_spec(),
			method: 'keeper_action',
			auth: {
				account: 'required',
				actor: 'required',
				roles: ['keeper'],
				credential_types: ['daemon_token']
			},
			input: object({ name: string, acting: ActingActor })
		};
		const app = create_test_app(
			[{ spec: keeper_spec, handler: () => ({ id: '1' }) }],
			{ auth_context: create_test_context() } // no keeper role
		);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('keeper_action', { name: 'test' })
		});
		assert.strictEqual(res.status, 403);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.forbidden);
	});

	test('succeeds for keeper action with daemon_token and keeper role', async () => {
		const keeper_spec: RequestResponseActionSpec = {
			...create_post_spec(),
			method: 'keeper_action',
			auth: {
				account: 'required',
				actor: 'required',
				roles: ['keeper'],
				credential_types: ['daemon_token']
			},
			input: object({ name: string, acting: ActingActor })
		};
		const app = create_test_app(
			[{ spec: keeper_spec, handler: (input: any) => ({ id: input.name }) }],
			{ auth_context: create_test_context([{ role: 'keeper' }]), credential_type: 'daemon_token' }
		);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('keeper_action', { name: 'test' })
		});
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.result.id, 'test');
	});

	test('returns forbidden for keeper action with session credential', async () => {
		const keeper_spec: RequestResponseActionSpec = {
			...create_post_spec(),
			method: 'keeper_action',
			auth: {
				account: 'required',
				actor: 'required',
				roles: ['keeper'],
				credential_types: ['daemon_token']
			},
			input: object({ name: string, acting: ActingActor })
		};
		const app = create_test_app([{ spec: keeper_spec, handler: () => ({ id: '1' }) }], {
			auth_context: create_test_context([{ role: 'keeper' }]),
			credential_type: 'session'
		});

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('keeper_action', { name: 'test' })
		});
		assert.strictEqual(res.status, 403);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.forbidden);
	});

	test('returns forbidden for keeper action with api_token credential', async () => {
		const keeper_spec: RequestResponseActionSpec = {
			...create_post_spec(),
			method: 'keeper_action',
			auth: {
				account: 'required',
				actor: 'required',
				roles: ['keeper'],
				credential_types: ['daemon_token']
			},
			input: object({ name: string, acting: ActingActor })
		};
		const app = create_test_app([{ spec: keeper_spec, handler: () => ({ id: '1' }) }], {
			auth_context: create_test_context([{ role: 'keeper' }]),
			credential_type: 'api_token'
		});

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('keeper_action', { name: 'test' })
		});
		assert.strictEqual(res.status, 403);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.forbidden);
	});

	test('returns forbidden for keeper action with daemon_token but no keeper role', async () => {
		const keeper_spec: RequestResponseActionSpec = {
			...create_post_spec(),
			method: 'keeper_action',
			auth: {
				account: 'required',
				actor: 'required',
				roles: ['keeper'],
				credential_types: ['daemon_token']
			},
			input: object({ name: string, acting: ActingActor })
		};
		const app = create_test_app([{ spec: keeper_spec, handler: () => ({ id: '1' }) }], {
			auth_context: create_test_context(),
			credential_type: 'daemon_token'
		});

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('keeper_action', { name: 'test' })
		});
		assert.strictEqual(res.status, 403);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.forbidden);
	});

	test('wrong-type _meta produces invalid_params not invalid_request', async () => {
		const app = create_test_app([
			{ spec: create_meta_spec(), handler: () => ({ ok: true as const }) }
		]);

		// _meta as a string — must pass the envelope (step 1) and fail at
		// per-action params validation (step 4) with invalid_params (-32602)
		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_with_meta', { name: 'test', _meta: 'not_an_object' })
		});
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_params);
	});

	test('valid _meta passes through to handler', async () => {
		let received_meta: unknown;
		const app = create_test_app([
			{
				spec: create_meta_spec(),
				handler: (input: any) => {
					received_meta = input._meta;
					return { ok: true as const };
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_with_meta', { name: 'test', _meta: { progressToken: 'tok-1' } })
		});
		assert.strictEqual(res.status, 200);
		assert.deepStrictEqual(received_meta, { progressToken: 'tok-1' });
	});

	test('ThrownJsonrpcError preserves data field', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => {
					throw jsonrpc_errors.invalid_params('bad field', { field: 'name', expected: 'string' });
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_params);
		assert.strictEqual(body.error.data.field, 'name');
		assert.strictEqual(body.error.data.expected, 'string');
	});
});

describe('GET dispatcher', () => {
	/**
	 * A read answers one caller at one moment, so no browser or proxy cache may
	 * store it — on every GET response, refusals included — while the POST
	 * route sends no such header.
	 */
	test('every GET response is Cache-Control: no-store, the POST route sets none', async () => {
		const app = create_test_app(
			[
				{ spec: create_get_spec(), handler: () => ({ items: [] }) },
				{ spec: create_post_spec(), handler: () => ({ id: 'x' }) }
			],
			{ auth_context: create_test_context() }
		);
		for (const url of [
			'/api/rpc?method=thing_list&id=1',
			'/api/rpc?method=nope&id=1',
			'/api/rpc?method=thing_create&id=1',
			'/api/rpc?id=1'
		]) {
			const res = await app.request(url);
			assert.strictEqual(res.headers.get('cache-control'), RPC_GET_CACHE_CONTROL, url);
		}
		assert.strictEqual(RPC_GET_CACHE_CONTROL, 'no-store');
		const post = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_create', { name: 'x' })
		});
		assert.strictEqual(post.status, 200);
		assert.isNull(post.headers.get('cache-control'));
	});

	test('a GET whose action handler throws answers a 500 carrying no-store', async () => {
		expect_logged_error('unhandled action handler error: thing_list Error: the handler failed');
		const app = create_test_app(
			[
				{
					spec: create_get_spec(),
					handler: () => {
						throw new Error('the handler failed');
					}
				}
			],
			{ auth_context: create_test_context() }
		);
		const res = await app.request('/api/rpc?method=thing_list&id=1');
		assert.strictEqual(res.status, 500);
		assert.strictEqual(res.headers.get('cache-control'), RPC_GET_CACHE_CONTROL);
	});

	test('the GET route declares no-store as its `response_headers`, the POST route none', () => {
		const [post_spec, get_spec] = create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: noop_notification_sender,
			path: '/api/rpc',
			actions: [],
			log: new Logger('test', { level: 'off' }),
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map()
		});
		assert.deepStrictEqual(get_spec!.response_headers, { 'Cache-Control': RPC_GET_CACHE_CONTROL });
		assert.strictEqual(post_spec!.response_headers, undefined);
	});

	test('dispatches side_effects:false action via query string', async () => {
		let received_input: unknown = 'sentinel';
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: (input) => {
					received_input = input;
					return { items: ['a', 'b'] };
				}
			}
		]);

		const res = await app.request('/api/rpc?method=thing_list&id=1');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.jsonrpc, '2.0');
		assert.deepStrictEqual(body.result.items, ['a', 'b']);
		assert.strictEqual(received_input, undefined);
	});

	test('void input schemas read ?params={} and ?params=null as the no-arg call', async () => {
		// GET parity for the POST-side void-schema test — the GET path parses
		// `params` out of the query string (separate code path from the POST
		// body parse, and no envelope refuses `null` there)
		for (const raw of ['{}', 'null']) {
			let received_input: unknown = 'sentinel';
			const app = create_test_app([
				{
					spec: create_get_spec(),
					handler: (input) => {
						received_input = input;
						return { items: [] };
					}
				}
			]);

			const res = await app.request(
				`/api/rpc?method=thing_list&id=1&params=${encodeURIComponent(raw)}`
			);
			assert.strictEqual(res.status, 200, `?params=${raw}`);
			assert.strictEqual(received_input, undefined, `?params=${raw}`);
		}
	});

	test('void input schemas reject any other ?params= with invalid_params', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		for (const raw of ['{"nope":1}', '[]', '1', '"x"']) {
			const res = await app.request(
				`/api/rpc?method=thing_list&id=1&params=${encodeURIComponent(raw)}`
			);
			assert.strictEqual(res.status, 400, `?params=${raw}`);
			const body = await res.json();
			assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_params, `?params=${raw}`);
		}
	});

	test('parses params from query string', async () => {
		let received_input: unknown;
		const app = create_test_app([
			{
				spec: create_get_with_input_spec(),
				handler: (input) => {
					received_input = input;
					return { results: ['found'] };
				}
			}
		]);

		const params = encodeURIComponent(JSON.stringify({ query: 'test', limit: 10 }));
		const res = await app.request(`/api/rpc?method=thing_search&id=1&params=${params}`);
		assert.strictEqual(res.status, 200);
		assert.deepStrictEqual(received_input, { query: 'test', limit: 10 });
	});

	test('rejects side_effects:true actions', async () => {
		const app = create_test_app([{ spec: create_post_spec(), handler: () => ({ id: '1' }) }], {
			auth_context: create_test_context()
		});

		const res = await app.request('/api/rpc?method=thing_create&id=1');
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_request);
		assert.ok(body.error.data.reason.includes('side effects'));
	});

	test('returns error for missing method query param', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		const res = await app.request('/api/rpc?id=1');
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	test('returns error for missing id query param', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		const res = await app.request('/api/rpc?method=thing_list');
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	test('parses integer id from query string', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: (_input, ctx) => ({ items: [String(ctx.request_id), typeof ctx.request_id] })
			}
		]);

		const res = await app.request('/api/rpc?method=thing_list&id=42');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.id, 42);
		assert.deepStrictEqual(body.result.items, ['42', 'number']);
	});

	test('parses zero id as number', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => ({ items: [] })
			}
		]);

		const res = await app.request('/api/rpc?method=thing_list&id=0');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.id, 0);
	});

	test('parses negative integer id as number', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => ({ items: [] })
			}
		]);

		const res = await app.request('/api/rpc?method=thing_list&id=-1');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.id, -1);
	});

	test('keeps string id that does not round-trip as number', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => ({ items: [] })
			}
		]);

		// "042" round-trips as "42", so it stays a string
		const res = await app.request('/api/rpc?method=thing_list&id=042');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.id, '042');
	});

	test('keeps non-numeric string id as string', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => ({ items: [] })
			}
		]);

		const res = await app.request('/api/rpc?method=thing_list&id=abc-123');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.id, 'abc-123');
	});

	test('keeps fractional numeric id as string per JSON-RPC spec', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => ({ items: [] })
			}
		]);

		// JSON-RPC spec: "Numbers SHOULD NOT contain fractional parts"
		const res = await app.request('/api/rpc?method=thing_list&id=3.14');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.id, '3.14');
	});

	test('keeps scientific notation id as string', async () => {
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: () => ({ items: [] })
			}
		]);

		// 1e5 parses to 100000 but String(100000) !== "1e5"
		const res = await app.request('/api/rpc?method=thing_list&id=1e5');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.id, '1e5');
	});

	test('returns error for invalid JSON in params', async () => {
		const app = create_test_app([
			{ spec: create_get_with_input_spec(), handler: () => ({ results: [] }) }
		]);

		const res = await app.request('/api/rpc?method=thing_search&id=1&params=not-json');
		assert.strictEqual(res.status, 400);
		const body = await res.json();
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_params);
	});

	test('duplicated method and id query keys take the first occurrence, not the last', async () => {
		const app = create_test_app([{ spec: create_get_spec(), handler: () => ({ items: [] }) }]);

		// Hono's `c.req.query()` keeps the first value of a duplicated key.
		// Pinned because the Rust twin's GET dispatch used to read the query
		// into a HashMap whose insertion semantics kept the LAST occurrence —
		// the same request dispatched a different method per backend.
		const res = await app.request('/api/rpc?method=thing_list&method=thing_missing&id=1&id=2');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.id, 1);
		assert.ok('result' in body, 'first-occurrence method should dispatch');
	});

	test('duplicated params query key takes the first occurrence', async () => {
		const app = create_test_app([
			{
				spec: create_get_with_input_spec(),
				handler: (input) => ({ results: [(input as { query: string }).query] })
			}
		]);

		const first = encodeURIComponent(JSON.stringify({ query: 'first', limit: 1 }));
		const second = encodeURIComponent(JSON.stringify({ query: 'second', limit: 1 }));
		const res = await app.request(
			`/api/rpc?method=thing_search&id=1&params=${first}&params=${second}`
		);
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.deepStrictEqual(body.result.results, ['first']);
	});
});

describe('RPC endpoint in app surface', () => {
	test('endpoint route specs appear in surface.routes', () => {
		const route_specs = create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/api/rpc',
			actions: [
				{ spec: create_post_spec(), handler: () => ({}) },
				{ spec: create_get_spec(), handler: () => ({}) }
			],
			log
		});

		const surface = generate_app_surface({ middleware_specs: [], route_specs });

		// two route entries (POST + GET on same path)
		assert.strictEqual(surface.routes.length, 2);
		assert.strictEqual(surface.routes[0]!.method, 'POST');
		assert.strictEqual(surface.routes[0]!.path, '/api/rpc');
		assert.strictEqual(surface.routes[1]!.method, 'GET');
		assert.strictEqual(surface.routes[1]!.path, '/api/rpc');
	});

	test('rpc_endpoints populated when passed to generate_app_surface', () => {
		const actions: Array<RpcAction> = [
			{ spec: create_post_spec(), handler: () => ({}) },
			{ spec: create_get_spec(), handler: () => ({}) }
		];
		const route_specs = create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: noop_notification_sender,
			path: '/api/rpc',
			actions,
			log,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map()
		});

		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs,
			rpc_endpoints: [{ path: '/api/rpc', actions }]
		});

		assert.deepStrictEqual(surface.rpc_endpoints, [
			{
				path: '/api/rpc',
				methods: [
					{
						name: 'thing_create',
						auth: { account: 'required', actor: 'none' },
						input_schema: surface.rpc_endpoints[0]!.methods[0]!.input_schema, // JSON Schema, non-trivial to inline
						output_schema: surface.rpc_endpoints[0]!.methods[0]!.output_schema,
						side_effects: true,
						description: 'Create a thing',
						rate_limit_key: null
					},
					{
						name: 'thing_list',
						auth: { account: 'none', actor: 'none' },
						input_schema: null,
						output_schema: surface.rpc_endpoints[0]!.methods[1]!.output_schema,
						side_effects: false,
						description: 'List things',
						rate_limit_key: null
					}
				]
			}
		]);
		// verify schemas are populated (not just null)
		assert.ok(surface.rpc_endpoints[0]!.methods[0]!.input_schema);
		assert.ok(surface.rpc_endpoints[0]!.methods[0]!.output_schema);
		assert.ok(surface.rpc_endpoints[0]!.methods[1]!.output_schema);
		// null input produces null schema
		assert.strictEqual(surface.rpc_endpoints[0]!.methods[1]!.input_schema, null);
	});
});

describe('ActionContext notify + signal', () => {
	test('ctx.notify is a function and no-ops on HTTP transport', async () => {
		let captured_notify: ((method: string, params: unknown) => void) | null = null;
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: (_input, ctx) => {
					captured_notify = ctx.notify;
					// invoking should not throw — HTTP transport drops notifications
					ctx.notify('something_progress', { foo: 'bar' });
					return { items: [] };
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 200);
		assert.strictEqual(typeof captured_notify, 'function');
	});

	test('ctx.signal is an AbortSignal tied to the Hono request', async () => {
		let captured_signal: unknown = null;
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: (_input, ctx) => {
					captured_signal = ctx.signal;
					return { items: [] };
				}
			}
		]);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 200);
		assert.ok(captured_signal instanceof AbortSignal);
	});

	test('ctx.signal reflects request abort', async () => {
		const controller = new AbortController();
		let captured_signal: unknown = null;
		const app = create_test_app([
			{
				spec: create_get_spec(),
				handler: (_input, ctx) => {
					captured_signal = ctx.signal;
					// abort before we return to simulate client disconnect mid-request
					controller.abort();
					return { items: [] };
				}
			}
		]);

		await app.request(
			new Request('http://localhost/api/rpc', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: rpc_request('thing_list'),
				signal: controller.signal
			})
		);
		assert.ok(captured_signal instanceof AbortSignal);
		assert.strictEqual(captured_signal.aborted, true);
	});
});

describe('ActionContext.notification_sender', () => {
	/** A sender that records each send's account and method. */
	const create_capture = (): {
		sender: NotificationSender;
		sent: Array<{ account_id: string; method: string }>;
	} => {
		const sent: Array<{ account_id: string; method: string }> = [];
		return {
			sender: {
				send_to_account: (account_id, message) => {
					sent.push({ account_id, method: message.method });
					return 1;
				}
			},
			sent
		};
	};

	test("a handler sends through the endpoint's sender", async () => {
		// no factory hands the handler a sender: the dispatcher does
		const { sender, sent } = create_capture();
		const account_id = create_uuid();
		let count: number | null = null;
		const app = create_test_app(
			[
				{
					spec: create_get_spec(),
					handler: (_input, ctx) => {
						count = ctx.notification_sender.send_to_account(
							account_id,
							create_jsonrpc_notification('poked', {})
						);
						return { items: [] };
					}
				}
			],
			{ notification_sender: sender }
		);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 200);
		assert.deepStrictEqual(sent, [{ account_id, method: 'poked' }]);
		assert.strictEqual(count, 1, "the endpoint's sender answered the send");
	});

	test('under DEV the sender checks a role_grant_offer notification against its spec', async () => {
		// the check sits in the dispatcher, so it covers a send from any factory
		const { sender, sent } = create_capture();
		const errors: Array<Array<unknown>> = [];
		const endpoint_log = new Logger('test', { level: 'off' });
		endpoint_log.error = (...args: Array<unknown>) => {
			errors.push(args);
		};
		const account_id = create_uuid();
		const app = create_test_app(
			[
				{
					spec: create_get_spec(),
					handler: (_input, ctx) => {
						// a `scope_kind` off the `ScopeKindName` grammar
						ctx.notification_sender.send_to_account(
							account_id,
							build_role_grant_revoked_notification({
								role_grant_id: create_uuid(),
								role: 'admin',
								scope_kind: 'GLOBAL',
								scope_id: null,
								reason: null
							})
						);
						return { items: [] };
					}
				}
			],
			{ notification_sender: sender, endpoint_log }
		);

		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: rpc_request('thing_list')
		});
		assert.strictEqual(res.status, 200);
		assert.deepStrictEqual(sent, [{ account_id, method: ROLE_GRANT_REVOKED_NOTIFICATION_METHOD }]);
		assert.deepStrictEqual(
			errors.map(([message]) => message),
			[`notification params schema mismatch: ${ROLE_GRANT_REVOKED_NOTIFICATION_METHOD}`]
		);
	});
});

describe('rate limit', () => {
	const make_limiter = (max_attempts: number): RateLimiter =>
		new RateLimiter({
			max_attempts,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: null
		});

	const account_keyed_spec = (): RequestResponseActionSpec => ({
		method: 'thing_throttled',
		kind: 'request_response',
		initiator: 'frontend',
		auth: { account: 'required', actor: 'none' },
		side_effects: true,
		input: object({ name: string }),
		output: object({ ok: literal(true) }),
		async: true,
		description: 'Account-keyed throttled action',
		rate_limit: 'account'
	});

	test('registration rejects public + account-keyed', () => {
		const bad_spec: RequestResponseActionSpec = {
			...account_keyed_spec(),
			auth: { account: 'none', actor: 'none' }
		};
		assert.throws(
			() =>
				create_rpc_endpoint({
					record_role_snapshot_refusal: null,
					notification_sender: noop_notification_sender,
					action_ip_rate_limiter: null,
					action_account_rate_limiter: null,
					action_mutation_rate_limiter: null,
					action_method_rate_limiters: new Map(),
					path: '/api/rpc',
					actions: [{ spec: bad_spec, handler: () => ({ ok: true as const }) }],
					log
				}),
			/auth\.account !== 'required'.*account-keyed/
		);
	});

	test('registration rejects public + both', () => {
		const bad_spec: RequestResponseActionSpec = {
			...account_keyed_spec(),
			auth: { account: 'none', actor: 'none' },
			rate_limit: 'both'
		};
		assert.throws(
			() =>
				create_rpc_endpoint({
					record_role_snapshot_refusal: null,
					notification_sender: noop_notification_sender,
					action_ip_rate_limiter: null,
					action_account_rate_limiter: null,
					action_mutation_rate_limiter: null,
					action_method_rate_limiters: new Map(),
					path: '/api/rpc',
					actions: [{ spec: bad_spec, handler: () => ({ ok: true as const }) }],
					log
				}),
			/auth\.account !== 'required'.*account-keyed/
		);
	});

	/**
	 * `ActionSpec.auth` is the same `RouteAuth` a route spec carries, so
	 * `required_scope` parses here — but only `apply_route_specs` mounts a guard
	 * from it, and `perform_action` never reads it. Declaring it on an action
	 * would be a security control that silently does nothing, which is the exact
	 * shape token scoping exists to refuse. Registration rejects it instead.
	 */
	test('registration rejects auth.required_scope on an action spec', () => {
		const bad_spec: RequestResponseActionSpec = {
			...account_keyed_spec(),
			auth: { account: 'required', actor: 'none', required_scope: 'surface:db_admin' }
		};
		assert.throws(
			() =>
				create_rpc_endpoint({
					record_role_snapshot_refusal: null,
					notification_sender: noop_notification_sender,
					action_ip_rate_limiter: null,
					action_account_rate_limiter: null,
					action_mutation_rate_limiter: null,
					action_method_rate_limiters: new Map(),
					path: '/api/rpc',
					actions: [{ spec: bad_spec, handler: () => ({ ok: true as const }) }],
					log
				}),
			/auth\.required_scope.*route specs only/
		);
	});

	test('registration allows public + ip-keyed', () => {
		const ok_spec: RequestResponseActionSpec = {
			...account_keyed_spec(),
			auth: { account: 'none', actor: 'none' },
			rate_limit: 'ip'
		};
		assert.doesNotThrow(() =>
			create_rpc_endpoint({
				record_role_snapshot_refusal: null,
				notification_sender: noop_notification_sender,
				action_ip_rate_limiter: null,
				action_account_rate_limiter: null,
				action_mutation_rate_limiter: null,
				action_method_rate_limiters: new Map(),
				path: '/api/rpc',
				actions: [{ spec: ok_spec, handler: () => ({ ok: true as const }) }],
				log
			})
		);
	});

	test('account limiter blocks once exhausted', async () => {
		const limiter = make_limiter(2);
		const auth_context = create_test_context();
		const app = create_test_app(
			[{ spec: account_keyed_spec(), handler: () => ({ ok: true as const }) }],
			{ auth_context, credential_type: 'session', action_account_rate_limiter: limiter }
		);

		const send = () =>
			app.request(
				new Request('http://localhost/api/rpc', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: rpc_request('thing_throttled', { name: 'a' })
				})
			);

		const first = await (await send()).json();
		assert.strictEqual(first.result?.ok, true);
		const second = await (await send()).json();
		assert.strictEqual(second.result?.ok, true);
		const third_response = await send();
		const third = await third_response.json();
		assert.strictEqual(third_response.status, 429);
		assert.strictEqual(third.error?.code, JSONRPC_ERROR_CODES.rate_limited);
		assert.strictEqual(typeof third.error?.data?.retry_after, 'number');
	});

	test('a 429 answers Retry-After as the ceiling of data.retry_after, on POST and GET', async () => {
		const auth_context = create_test_context();
		const read_spec: RequestResponseActionSpec = {
			...account_keyed_spec(),
			method: 'thing_read_throttled',
			side_effects: false
		};
		const app = create_test_app(
			[
				{ spec: account_keyed_spec(), handler: () => ({ ok: true as const }) },
				{ spec: read_spec, handler: () => ({ ok: true as const }) }
			],
			{ auth_context, credential_type: 'session', action_account_rate_limiter: make_limiter(1) }
		);
		const post = () =>
			app.request(
				new Request('http://localhost/api/rpc', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: rpc_request('thing_throttled', { name: 'a' })
				})
			);
		const get = () =>
			app.request(
				`/api/rpc?method=thing_read_throttled&id=1&params=${encodeURIComponent('{"name":"a"}')}`
			);
		const allowed = await post();
		assert.strictEqual(allowed.status, 200);
		assert.isNull(allowed.headers.get('retry-after'));
		for (const [label, send] of [
			['POST', post],
			['GET', get]
		] as const) {
			const res = await send();
			assert.strictEqual(res.status, 429, label);
			const body = await res.json();
			assert.strictEqual(body.error?.code, JSONRPC_ERROR_CODES.rate_limited, label);
			assert_rate_limit_retry_after_header(res, body.error.data);
		}
		// another refusal derives no header
		const invalid = await app.request(
			new Request('http://localhost/api/rpc', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: rpc_request('no_such_method', {})
			})
		);
		assert.strictEqual(invalid.status, 404);
		assert.isNull(invalid.headers.get('retry-after'));
	});

	test('per-account isolation — separate budgets', async () => {
		const limiter = make_limiter(1);
		// Account-keyed rate limiting hashes on `account.id`. `create_test_context()`
		// returns the shared default account; build a second context with a
		// distinct account so the two contexts hash to different buckets.
		const actor_a = create_test_context();
		const base_b = create_test_context();
		const actor_b = {
			...base_b,
			account: { ...base_b.account, id: 'acc_2' as Uuid, username: 'beta' },
			actor: create_test_actor({ id: 'act_2', account_id: 'acc_2' })
		};

		const make_app = (auth_context: ReturnType<typeof create_test_context>) =>
			create_test_app([{ spec: account_keyed_spec(), handler: () => ({ ok: true as const }) }], {
				auth_context,
				credential_type: 'session',
				action_account_rate_limiter: limiter
			});

		const app_a = make_app(actor_a);
		const app_b = make_app(actor_b);

		const send_a = () =>
			app_a.request(
				new Request('http://localhost/api/rpc', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: rpc_request('thing_throttled', { name: 'a' })
				})
			);
		const send_b = () =>
			app_b.request(
				new Request('http://localhost/api/rpc', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: rpc_request('thing_throttled', { name: 'b' })
				})
			);

		// account a consumes their entire budget
		assert.strictEqual((await (await send_a()).json()).result?.ok, true);
		assert.strictEqual((await send_a()).status, 429);
		// account b has not started — still allowed
		assert.strictEqual((await (await send_b()).json()).result?.ok, true);
	});

	test('action without rate_limit is unaffected', async () => {
		const limiter = make_limiter(1);
		const auth_context = create_test_context();
		// post_spec has no rate_limit set
		const app = create_test_app([{ spec: create_post_spec(), handler: () => ({ id: 'x' }) }], {
			auth_context,
			credential_type: 'session',
			action_account_rate_limiter: limiter
		});

		const send = () =>
			app.request(
				new Request('http://localhost/api/rpc', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: rpc_request('thing_create', { name: 'x' })
				})
			);

		// budget is 1 but the action ignores it — both calls succeed.
		assert.strictEqual((await (await send()).json()).result?.id, 'x');
		assert.strictEqual((await (await send()).json()).result?.id, 'x');
	});

	test('null limiter skips check (silent partial enforcement)', async () => {
		const auth_context = create_test_context();
		// no limiter wired — declared `rate_limit: 'account'` is silently a no-op
		const app = create_test_app(
			[{ spec: account_keyed_spec(), handler: () => ({ ok: true as const }) }],
			{
				auth_context,
				credential_type: 'session'
			}
		);

		const send = () =>
			app.request(
				new Request('http://localhost/api/rpc', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: rpc_request('thing_throttled', { name: 'a' })
				})
			);

		// 100 calls all pass because no limiter is wired
		for (let i = 0; i < 5; i++) {
			assert.strictEqual((await (await send()).json()).result?.ok, true);
		}
	});

	// The limiter runs ahead of param validation, matching the Rust
	// dispatcher: a flood of malformed bodies must cost the sender its quota
	// rather than slipping past on a cheap 400.
	test('malformed params still charge the budget — third call is rate_limited', async () => {
		const limiter = make_limiter(2);
		const auth_context = create_test_context();
		const app = create_test_app(
			[{ spec: account_keyed_spec(), handler: () => ({ ok: true as const }) }],
			{ auth_context, credential_type: 'session', action_account_rate_limiter: limiter }
		);

		// `name` must be a string — every call is malformed.
		const send = () =>
			app.request(
				new Request('http://localhost/api/rpc', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: rpc_request('thing_throttled', { name: 42 })
				})
			);

		const first = await (await send()).json();
		assert.strictEqual(first.error?.code, JSONRPC_ERROR_CODES.invalid_params);
		const second = await (await send()).json();
		assert.strictEqual(second.error?.code, JSONRPC_ERROR_CODES.invalid_params);
		const third_response = await send();
		const third = await third_response.json();
		assert.strictEqual(third_response.status, 429);
		assert.strictEqual(third.error?.code, JSONRPC_ERROR_CODES.rate_limited);
	});

	test('__proto__ params charge the budget — the second call is rate_limited', async () => {
		const limiter = make_limiter(1);
		const auth_context = create_test_context();
		const app = create_test_app(
			[{ spec: account_keyed_spec(), handler: () => ({ ok: true as const }) }],
			{ auth_context, credential_type: 'session', action_account_rate_limiter: limiter }
		);
		const send = () =>
			app.request(
				new Request('http://localhost/api/rpc', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: '{"jsonrpc":"2.0","id":"1","method":"thing_throttled","params":{"name":"a","__proto__":{}}}'
				})
			);
		const first = await (await send()).json();
		assert.deepStrictEqual(first.error?.data, { reason: ERROR_PARAMS_PROTO_KEY });
		const second_response = await send();
		assert.strictEqual(second_response.status, 429);
	});

	test('malformed params on a non-limited spec are still invalid_params', async () => {
		const limiter = make_limiter(1);
		const auth_context = create_test_context();
		const app = create_test_app([{ spec: create_post_spec(), handler: () => ({ id: 'x' }) }], {
			auth_context,
			credential_type: 'session',
			action_account_rate_limiter: limiter
		});

		const send = () =>
			app.request(
				new Request('http://localhost/api/rpc', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: rpc_request('thing_create', { name: 42 })
				})
			);

		for (let i = 0; i < 3; i++) {
			const body = await (await send()).json();
			assert.strictEqual(body.error?.code, JSONRPC_ERROR_CODES.invalid_params);
		}
	});

	// The authority gates still precede the limiter: an anonymous caller on a
	// public ip-keyed spec is answered by the 401 the spec's own auth demands,
	// never by a 429, so the limiter can never mask an auth outcome.
	test('an unauthenticated caller sees the 401 gate before the ip limiter', async () => {
		const limiter = make_limiter(1);
		const ip_keyed_spec: RequestResponseActionSpec = {
			...account_keyed_spec(),
			method: 'thing_ip_throttled',
			auth: { account: 'required', actor: 'none' },
			rate_limit: 'ip'
		};
		const app = create_test_app([{ spec: ip_keyed_spec, handler: () => ({ ok: true as const }) }], {
			action_ip_rate_limiter: limiter
		});

		const send = () =>
			app.request(
				new Request('http://localhost/api/rpc', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: rpc_request('thing_ip_throttled', { name: 'a' })
				})
			);

		// Budget is 1, but no call ever reaches the limiter: every one is 401.
		for (let i = 0; i < 3; i++) {
			const res = await send();
			assert.strictEqual(res.status, 401);
			const body = await res.json();
			assert.strictEqual(body.error?.code, JSONRPC_ERROR_CODES.unauthenticated);
		}
	});

	test('registration rejects public + mutation', () => {
		const bad_spec: RequestResponseActionSpec = {
			...account_keyed_spec(),
			auth: { account: 'optional', actor: 'none' },
			rate_limit: 'mutation'
		};
		assert.throws(
			() =>
				create_rpc_endpoint({
					record_role_snapshot_refusal: null,
					notification_sender: noop_notification_sender,
					action_ip_rate_limiter: null,
					action_account_rate_limiter: null,
					action_mutation_rate_limiter: null,
					action_method_rate_limiters: new Map(),
					path: '/api/rpc',
					actions: [{ spec: bad_spec, handler: () => ({ ok: true as const }) }],
					log
				}),
			/rate_limit: 'mutation' but auth\.account !== 'required'/
		);
	});

	describe('the mutation class', () => {
		const mutation_spec = (): RequestResponseActionSpec => ({
			...account_keyed_spec(),
			method: 'thing_mutated',
			rate_limit: 'mutation'
		});
		const second_account_context = () => {
			const base = create_test_context();
			return {
				...base,
				account: { ...base.account, id: 'acc_2' as Uuid, username: 'beta' },
				actor: create_test_actor({ id: 'act_2', account_id: 'acc_2' })
			};
		};
		const sender =
			(app: Hono, method = 'thing_mutated') =>
			() =>
				app.request(
					new Request('http://localhost/api/rpc', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: rpc_request(method, { name: 'a' })
					})
				);

		test('a burst under the budget passes, the call past it is shed, per account', async () => {
			const mutation_limiter = make_limiter(3);
			const make_app = (auth_context: ReturnType<typeof create_test_context>) =>
				create_test_app([{ spec: mutation_spec(), handler: () => ({ ok: true as const }) }], {
					auth_context,
					credential_type: 'session',
					action_mutation_rate_limiter: mutation_limiter
				});
			const send_a = sender(make_app(create_test_context()));
			const send_b = sender(make_app(second_account_context()));
			for (let i = 0; i < 3; i++) {
				assert.strictEqual((await (await send_a()).json()).result?.ok, true, `call ${i}`);
			}
			const shed = await send_a();
			assert.strictEqual(shed.status, 429);
			const body = await shed.json();
			assert.strictEqual(body.error?.code, JSONRPC_ERROR_CODES.rate_limited);
			assert.strictEqual(typeof body.error?.data?.retry_after, 'number');
			// another account's budget is its own
			assert.strictEqual((await (await send_b()).json()).result?.ok, true);
		});

		test('charges the mutation limiter alone, never the account one', async () => {
			const account_limiter = make_limiter(1);
			const mutation_limiter = make_limiter(5);
			const auth_context = create_test_context();
			const app = create_test_app(
				[
					{ spec: mutation_spec(), handler: () => ({ ok: true as const }) },
					{ spec: account_keyed_spec(), handler: () => ({ ok: true as const }) }
				],
				{
					auth_context,
					credential_type: 'session',
					action_account_rate_limiter: account_limiter,
					action_mutation_rate_limiter: mutation_limiter
				}
			);
			const send_mutation = sender(app);
			const send_account = sender(app, 'thing_throttled');
			for (let i = 0; i < 3; i++) {
				assert.strictEqual((await (await send_mutation()).json()).result?.ok, true);
			}
			// the account budget of 1 is untouched by the mutations
			assert.strictEqual((await (await send_account()).json()).result?.ok, true);
			assert.strictEqual((await send_account()).status, 429);
			// and exhausting it leaves the mutation budget open
			assert.strictEqual((await (await send_mutation()).json()).result?.ok, true);
		});

		test('a null mutation limiter turns the check off', async () => {
			const app = create_test_app(
				[{ spec: mutation_spec(), handler: () => ({ ok: true as const }) }],
				{
					auth_context: create_test_context(),
					credential_type: 'session',
					action_account_rate_limiter: make_limiter(1)
				}
			);
			const send = sender(app);
			for (let i = 0; i < 3; i++) {
				assert.strictEqual((await (await send()).json()).result?.ok, true);
			}
		});
	});

	test('surface exposes rate_limit_key on RPC method', () => {
		const actions = [{ spec: account_keyed_spec(), handler: () => ({ ok: true as const }) }];
		const route_specs = create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: noop_notification_sender,
			path: '/api/rpc',
			actions,
			log,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map()
		});
		const surface = generate_app_surface({
			middleware_specs: [],
			route_specs,
			rpc_endpoints: [{ path: '/api/rpc', actions }]
		});
		assert.strictEqual(surface.rpc_endpoints[0]!.methods[0]!.rate_limit_key, 'account');
	});
});

describe('review probe: prototype-shaped params keys, POST and GET', () => {
	const read_spec = (method: string, input: AnySchema): RequestResponseActionSpec => ({
		method,
		kind: 'request_response',
		initiator: 'frontend',
		auth: { account: 'none', actor: 'none' },
		side_effects: false,
		input,
		output: loose_object({}),
		async: true,
		description: method
	});
	const received: Array<{ method: string; input: unknown }> = [];
	const app = create_test_app(
		(
			[
				['p_void', fuz_void],
				['p_strict', object({ a: string })],
				['p_loose', loose_object({ a: string })],
				['p_nested', object({ f: object({ a: string }) })]
			] as const
		).map(([method, input]) => ({
			spec: read_spec(method, input),
			handler: (input: unknown) => {
				received.push({ method, input });
				const proto_x = (input as any)?.x;
				return { proto_x: proto_x ?? null };
			}
		}))
	);
	const call = async (verb: 'POST' | 'GET', method: string, params_json: string) => {
		const res =
			verb === 'POST'
				? await app.request('/api/rpc', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: `{"jsonrpc":"2.0","id":"1","method":"${method}","params":${params_json}}`
					})
				: await app.request(
						`/api/rpc?method=${method}&id=1&params=${encodeURIComponent(params_json)}`
					);
		const body = await res.json();
		return {
			status: res.status,
			code: body.error?.code ?? null,
			reason: body.error?.data?.reason ?? null,
			result: body.result
		};
	};
	const PROTO = ERROR_PARAMS_PROTO_KEY;
	// [method, params, expected status, expected reason] — POST and GET must
	// agree; an own `__proto__` anywhere is the dispatcher's reasoned refusal,
	// ahead of every schema, while `constructor` is an ordinary key
	const cases: Array<[string, string, number, string | null]> = [
		['p_void', '{"constructor":{"x":1}}', 400, null],
		['p_void', '{"__proto__":null}', 400, PROTO],
		['p_strict', '{"a":"x","constructor":{"x":1}}', 400, null],
		['p_strict', '{"a":"x","__proto__":null}', 400, PROTO],
		['p_strict', '{"a":"x","__proto__":{"x":1}}', 400, PROTO],
		['p_strict', '{"a":1,"__proto__":{"x":1}}', 400, PROTO],
		['p_loose', '{"a":"x","__proto__":{"x":1}}', 400, PROTO],
		['p_loose', '{"a":"x","b":{"c":[{"__proto__":{"x":1}}]}}', 400, PROTO],
		['p_loose', '{"a":"x","constructor":{"x":1}}', 200, null],
		['p_nested', '{"f":{"a":"x","__proto__":{"x":1}}}', 400, PROTO],
		['p_nested', '{"f":{"a":"x"},"__proto__":{"x":1}}', 400, PROTO]
	];
	for (const [method, params, expected, expected_reason] of cases) {
		test(`${method} ${params} → ${expected} on POST and GET`, async () => {
			received.length = 0;
			const post = await call('POST', method, params);
			const get = await call('GET', method, params);
			assert.strictEqual(post.status, expected, `POST ${JSON.stringify(post)}`);
			assert.deepStrictEqual(get, post, 'GET answers as POST');
			if (expected === 400) assert.strictEqual(post.code, JSONRPC_ERROR_CODES.invalid_params);
			assert.strictEqual(post.reason, expected_reason);
			if (expected_reason === PROTO)
				assert.deepStrictEqual(received, [], 'refused before dispatch');
			for (const r of received) {
				// nothing a handler sees inherits from a client-sent prototype
				assert.strictEqual((r.input as any)?.x, undefined, 'no inherited x');
			}
		});
	}

	test('non-object GET params holding a __proto__ key are the schema refusal, without the reason', async () => {
		// only object params are walked, as the Rust twin's shape check answers
		// a non-object `params` ahead of its walk
		for (const method of ['p_void', 'p_strict', 'p_loose']) {
			received.length = 0;
			const get = await call('GET', method, '[{"__proto__":{"x":1}}]');
			assert.strictEqual(get.status, 400, method);
			assert.strictEqual(get.code, JSONRPC_ERROR_CODES.invalid_params, method);
			assert.strictEqual(get.reason, null, method);
			assert.deepStrictEqual(received, [], method);
		}
	});

	test('a frame-level own __proto__ cannot supply params, id, or method', async () => {
		received.length = 0;
		const res = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{"jsonrpc":"2.0","id":"1","method":"p_strict","__proto__":{"params":{"a":"x"}}}'
		});
		const body = await res.json();
		assert.strictEqual(res.status, 400);
		assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.invalid_params);
		assert.deepStrictEqual(received, []);
		const res2 = await app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{"jsonrpc":"2.0","__proto__":{"id":"1","method":"p_void"}}'
		});
		assert.strictEqual(res2.status, 400);
		assert.strictEqual((await res2.json()).error.code, JSONRPC_ERROR_CODES.invalid_request);
	});
});
