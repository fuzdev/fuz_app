/**
 * `AppServerOptions.action_method_rate_limits` through `create_app_server`:
 * a budget naming a method no endpoint mounts, on a spec with no
 * `rate_limit` class or `'both'`, or on a method whose endpoints mount specs
 * of different classes, refuses assembly in either `rate_limiters`
 * mode (and what assembly built is disposed); options build one limiter
 * under `'enforced'` and none under `'disabled_for_testing'`, an instance is
 * used as given in either mode; and the mounted RPC endpoint answers a spent
 * budget with the class refusal's 429 and `retry_after`.
 *
 * The gate itself — key, order, recording — is
 * `actions/perform_action.method_rate_limit.test.ts`.
 *
 * @module
 */

import { afterEach, assert, describe, test, vi } from 'vitest';
import { literal, object, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';

import { create_health_route_spec } from '#lib/http/common_routes.ts';
import {
	APP_SERVER_RATE_LIMITER_KEYS,
	create_app_server,
	type AppServer,
	type AppServerOptions
} from '#lib/server/app_server.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import { create_stub_app_backend, create_stub_app_deps } from '#lib/testing/stubs.ts';
import { create_recording_audit_emitter } from '#lib/testing/audit_drift_guard.ts';
import { create_loopback_app_server_options } from '#lib/testing/app_server.ts';
import { create_stub_upgrade } from '#lib/testing/ws_round_trip.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import type { RpcAction } from '#lib/actions/action_types.ts';
import { to_ws_actions } from '#lib/actions/protocol.ts';
import { RateLimiter, type RateLimitKey } from '#lib/rate_limiter.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';

const spec = (method: string, rate_limit?: RateLimitKey): RequestResponseActionSpec => ({
	method,
	kind: 'request_response',
	initiator: 'frontend',
	auth:
		rate_limit === undefined || rate_limit === 'ip'
			? { account: 'none', actor: 'none' }
			: { account: 'required', actor: 'none' },
	side_effects: false,
	input: fuz_void,
	output: object({ ok: literal(true) }),
	async: true,
	description: `test — ${rate_limit ?? 'classless'} method`,
	...(rate_limit === undefined ? {} : { rate_limit })
});

const action = (s: RequestResponseActionSpec): RpcAction => ({
	spec: s,
	handler: () => ({ ok: true as const })
});

const RPC_ACTIONS: Array<RpcAction> = [
	action(spec('thing_ip', 'ip')),
	action(spec('thing_ip_other', 'ip')),
	action(spec('thing_account', 'account')),
	action(spec('thing_mutation', 'mutation')),
	action(spec('thing_both', 'both')),
	action(spec('thing_classless'))
];

const BUDGET = { max_attempts: 2, window_ms: 60_000, cleanup_interval_ms: 0, max_keys: null };

/** A stub backend whose emitter takes listeners, as a WS mount registers one. */
const create_backend = () => {
	const deps = create_stub_app_deps();
	deps.audit = create_recording_audit_emitter().emitter;
	return create_stub_app_backend({ deps });
};

const options_with = (overrides: Partial<AppServerOptions>): AppServerOptions => ({
	...create_loopback_app_server_options(),
	backend: create_backend(),
	session_cookie_name: '__Host-test_session',
	auth_cleanup: 'off',
	create_route_specs: () => [create_health_route_spec()],
	rate_limiters: 'enforced',
	rpc_endpoints: [{ path: '/api/rpc', actions: RPC_ACTIONS }],
	...overrides
});

const servers: Array<AppServer> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(servers.splice(0).map((s) => s.close()));
});

/** Assemble, returning the server and the context its factories saw. */
const assemble = async (
	overrides: Partial<AppServerOptions>
): Promise<{ server: AppServer; context: AppServerContext }> => {
	let context: AppServerContext | null = null;
	const server = await create_app_server(
		options_with({
			create_route_specs: (ctx) => {
				context = ctx;
				return [create_health_route_spec()];
			},
			...overrides
		})
	);
	servers.push(server);
	assert.ok(context);
	return { server, context };
};

const assemble_rejects = async (overrides: Partial<AppServerOptions>): Promise<Error> => {
	try {
		servers.push(await create_app_server(options_with(overrides)));
	} catch (error) {
		assert.instanceOf(error, Error);
		return error;
	}
	assert.fail('assembly should have thrown');
};

describe('assembly refuses a budget it cannot charge', () => {
	for (const mode of ['enforced', 'disabled_for_testing'] as const) {
		test(`under ${mode}, a method no endpoint mounts`, async () => {
			const error = await assemble_rejects({
				rate_limiters: mode,
				action_method_rate_limits: { thing_missing: BUDGET }
			});
			assert.strictEqual(
				error.message,
				"create_app_server: action_method_rate_limits: method rate limit names 'thing_missing', " +
					'which the action registry does not mount'
			);
		});

		test(`under ${mode}, a spec with no class`, async () => {
			const error = await assemble_rejects({
				rate_limiters: mode,
				action_method_rate_limits: { thing_classless: BUDGET }
			});
			assert.strictEqual(
				error.message,
				"create_app_server: action_method_rate_limits: method rate limit on 'thing_classless' " +
					'needs a rate-limit class on its spec to key the budget (ip, account or mutation)'
			);
		});

		test(`under ${mode}, a spec of class 'both'`, async () => {
			const error = await assemble_rejects({
				rate_limiters: mode,
				action_method_rate_limits: { thing_both: BUDGET }
			});
			assert.strictEqual(
				error.message,
				"create_app_server: action_method_rate_limits: method rate limit on 'thing_both': " +
					"the spec's class 'both' keys two buckets, so the budget has no single key " +
					'(use ip, account or mutation)'
			);
		});
	}

	test('a method whose endpoints mount specs of different classes', async () => {
		const ws_account = action(spec('thing_ip', 'account'));
		const error = await assemble_rejects({
			upgrade_websocket: create_stub_upgrade().upgradeWebSocket,
			ws_endpoints: [
				{ path: '/api/ws', actions: to_ws_actions([ws_account]), receive_timeout: null }
			],
			action_method_rate_limits: { thing_ip: BUDGET }
		});
		assert.strictEqual(
			error.message,
			"create_app_server: action_method_rate_limits: method rate limit on 'thing_ip': " +
				'its endpoints mount specs of different classes (ip, account), ' +
				'so the budget has no single key'
		);
	});

	test('a refused assembly disposes the budgets it built', async () => {
		const dispose = vi.spyOn(RateLimiter.prototype, 'dispose');
		await assemble_rejects({
			action_method_rate_limits: { thing_ip: BUDGET, thing_missing: BUDGET }
		});
		// the class limiters and the one budget built before the refusal
		assert.strictEqual(dispose.mock.contexts.length, APP_SERVER_RATE_LIMITER_KEYS.length + 2);
		assert.strictEqual(new Set(dispose.mock.contexts).size, dispose.mock.contexts.length);
	});

	test('a method mounted only on a ws endpoint counts as mounted', async () => {
		const ws_only = action(spec('thing_ws_only', 'ip'));
		const { context } = await assemble({
			upgrade_websocket: create_stub_upgrade().upgradeWebSocket,
			ws_endpoints: [{ path: '/api/ws', actions: to_ws_actions([ws_only]), receive_timeout: null }],
			action_method_rate_limits: { thing_ws_only: BUDGET }
		});
		assert.ok(context.action_method_rate_limiters.has('thing_ws_only'));
	});

	test('options out of range dispose the budgets built before them', async () => {
		const dispose = vi.spyOn(RateLimiter.prototype, 'dispose');
		const error = await assemble_rejects({
			action_method_rate_limits: {
				thing_ip: BUDGET,
				thing_account: { ...BUDGET, max_attempts: Number.NaN }
			}
		});
		assert.instanceOf(error, RangeError);
		assert.strictEqual(
			dispose.mock.contexts.filter((l) => (l as RateLimiter).options.max_attempts === 2).length,
			1,
			'the budget built first'
		);
		assert.strictEqual(dispose.mock.calls.length, APP_SERVER_RATE_LIMITER_KEYS.length + 1);
	});
});

describe('resolution', () => {
	test("under 'enforced', options build one limiter per method", async () => {
		const { context } = await assemble({
			action_method_rate_limits: {
				thing_ip: BUDGET,
				thing_account: BUDGET,
				thing_mutation: BUDGET
			}
		});
		assert.deepStrictEqual(
			[...context.action_method_rate_limiters.keys()],
			['thing_ip', 'thing_account', 'thing_mutation']
		);
		const limiters = [...context.action_method_rate_limiters.values()];
		assert.strictEqual(new Set(limiters).size, 3, 'no shared bucket');
		assert.strictEqual(limiters[0]!.options.max_attempts, 2);
	});

	test("under 'disabled_for_testing', options build none and an instance is used", async () => {
		const injected = new RateLimiter(BUDGET);
		const dispose = vi.spyOn(injected, 'dispose');
		const { server, context } = await assemble({
			rate_limiters: 'disabled_for_testing',
			action_method_rate_limits: { thing_ip: BUDGET, thing_mutation: injected }
		});
		assert.deepStrictEqual([...context.action_method_rate_limiters.keys()], ['thing_mutation']);
		assert.strictEqual(context.action_method_rate_limiters.get('thing_mutation'), injected);
		await server.close();
		servers.splice(servers.indexOf(server), 1);
		assert.strictEqual(dispose.mock.calls.length, 0, 'an injected budget is the caller’s');
		injected.dispose();
	});

	test('a server closed disposes the budgets it built', async () => {
		const { server, context } = await assemble({ action_method_rate_limits: { thing_ip: BUDGET } });
		const dispose = vi.spyOn(context.action_method_rate_limiters.get('thing_ip')!, 'dispose');
		await server.close();
		servers.splice(servers.indexOf(server), 1);
		assert.strictEqual(dispose.mock.calls.length, 1);
	});
});

test('the mounted endpoint answers a spent budget as a class refusal', async () => {
	const class_ip = new RateLimiter({ ...BUDGET, max_attempts: 100 });
	const { server } = await assemble({
		action_method_rate_limits: { thing_ip: BUDGET },
		// the class budget is roomy, so the method's is what refuses
		action_ip_rate_limiter: class_ip
	});
	const send = (method: string) =>
		server.app.request('/api/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Host: 'localhost' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method })
		});
	for (let i = 0; i < 2; i++) {
		const ok = await send('thing_ip');
		assert.strictEqual(ok.status, 200, `call ${i}`);
	}
	const refused = await send('thing_ip');
	assert.strictEqual(refused.status, 429);
	const body = await refused.json();
	assert.strictEqual(body.error.code, JSONRPC_ERROR_CODES.rate_limited);
	assert.strictEqual(body.error.message, 'rate limited');
	assert.deepStrictEqual(Object.keys(body.error.data), ['retry_after']);
	assert.strictEqual(typeof body.error.data.retry_after, 'number');
	// another ip method keeps its own way through
	assert.strictEqual((await send('thing_ip_other')).status, 200);
	class_ip.dispose();
});
