/**
 * The context account is the identity pair on every transport.
 *
 * A handler holding `route.auth.account` (REST) or `ctx.auth.account` (HTTP
 * RPC and WebSocket) holds `{id, username}` — never the password hash, never
 * the audit columns — whichever credential resolved it: a session cookie, a
 * bearer token, or the daemon token. Each credential leg reads the account
 * through `query_account_by_id`, so this pins its projection end to end: put
 * `password_hash` back into it and every row below fails.
 *
 * Every request runs the assembled app's whole middleware chain; the
 * WebSocket upgrade goes through `create_stub_upgrade` and the socket's
 * events are built from the `Context` the chain left.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import * as s from '@fuzdev/fuz_schema/schema.ts';
import { ActingActor } from '#lib/primitive_schemas.ts';

import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import { define_route, type RouteSpec } from '#lib/http/route_spec.ts';
import { route_ok } from '#lib/http/route_result.ts';
import { rpc_action, type RpcAction } from '#lib/actions/action_types.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { protocol_actions } from '#lib/actions/protocol.ts';
import { rpc_call } from '#lib/testing/rpc_helpers.ts';
import {
	create_fake_ws,
	create_stub_upgrade,
	dispatch_ws_message,
	type StubUpgrade
} from '#lib/testing/ws_round_trip.ts';

import { describe_db } from '../auth_db_default.ts';

const session_cookie_name = '__Host-test_session';
const RPC_PATH = '/api/rpc';
const WS_PATH = '/api/ws';
const ACCOUNT_KEYS_PATH = '/api/test_account_keys';
const ACTOR_ACCOUNT_KEYS_PATH = '/api/test_actor_account_keys';

/** What every probe answers: the context account's own keys, sorted. */
const AccountKeysOutput = s.object({ keys: s.array(s.string) });

const IDENTITY_PAIR_KEYS = ['id', 'username'];

const account_keys = (account: object): { keys: Array<string> } => ({
	keys: Object.keys(account).sort()
});

const create_route_specs = (): Array<RouteSpec> => [
	define_route({
		method: 'GET',
		path: ACCOUNT_KEYS_PATH,
		auth: { account: 'required', actor: 'none' },
		description: 'Answer the account-grain context account keys',
		input: s.literal(null),
		output: AccountKeysOutput,
		handler: (route) => route_ok(account_keys(route.auth.account))
	}),
	define_route({
		method: 'GET',
		path: ACTOR_ACCOUNT_KEYS_PATH,
		auth: { account: 'required', actor: 'required' },
		description: 'Answer the actor-grain context account keys',
		input: s.literal(null),
		query: s.object({ acting: ActingActor }),
		output: AccountKeysOutput,
		handler: (route) => route_ok(account_keys(route.auth.account))
	})
];

const account_keys_action_spec = {
	method: 'test_account_keys',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: s.void,
	output: AccountKeysOutput,
	async: true,
	description: 'Answer the account-grain context account keys'
} satisfies RequestResponseActionSpec;

const actor_account_keys_action_spec = {
	...account_keys_action_spec,
	method: 'test_actor_account_keys',
	auth: { account: 'required', actor: 'required' },
	input: s.object({ acting: ActingActor }),
	description: 'Answer the actor-grain context account keys'
} satisfies RequestResponseActionSpec;

const actions: Array<RpcAction> = [
	rpc_action(account_keys_action_spec, (_input, ctx) => account_keys(ctx.auth.account)),
	rpc_action(actor_account_keys_action_spec, (_input, ctx) => account_keys(ctx.auth.account))
];

interface Credential {
	name: string;
	/** Headers for a REST or RPC request, with the defaults the helper adds. */
	headers: (test_app: TestApp) => Record<string, string>;
	/** Whether a default `Origin` would discard the credential (bearer). */
	no_origin: boolean;
}

const CREDENTIALS: Array<Credential> = [
	{ name: 'session cookie', headers: (t) => t.create_session_headers(), no_origin: false },
	{ name: 'bearer token', headers: (t) => t.create_bearer_headers(), no_origin: true },
	{ name: 'daemon token', headers: (t) => t.create_daemon_token_headers(), no_origin: true }
];

const create_app = async (db: Parameters<typeof create_test_app>[0]['db']) => {
	const stub = create_stub_upgrade();
	const test_app = await create_test_app({
		session_cookie_name,
		create_route_specs,
		rpc_endpoints: [{ path: RPC_PATH, actions }],
		app_options: {
			upgrade_websocket: stub.upgradeWebSocket,
			ws_endpoints: [{ path: WS_PATH, actions: [...protocol_actions, ...actions] }]
		},
		db
	});
	return { test_app, stub };
};

/** Upgrade through the assembled app, open the socket, and call `method` once. */
const ws_call = async (
	test_app: TestApp,
	stub: StubUpgrade,
	headers: Record<string, string>,
	method: string,
	params?: unknown
): Promise<any> => {
	const upgrades_before = stub.upgrades.length;
	const res = await test_app.app.request(WS_PATH, {
		headers: { host: 'localhost', ...headers, upgrade: 'websocket' }
	});
	assert.strictEqual(res.status, 200, `upgrade refused: ${await res.text()}`);
	assert.strictEqual(stub.upgrades.length, upgrades_before + 1);
	const { c, create_events } = stub.upgrades.at(-1)!;
	const events = await create_events(c);
	const fake = create_fake_ws();
	await (events.onOpen?.(new Event('open'), fake.ws) as Promise<void> | void);
	assert.deepStrictEqual(fake.closes, [], 'socket closed at admission');
	await dispatch_ws_message(
		events.onMessage!,
		new MessageEvent('message', {
			data: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
		}),
		fake.ws
	);
	const frame = fake.sends.map((f) => JSON.parse(f)).find((f) => f.id === 1);
	assert.ok(frame, 'no response frame');
	return frame;
};

describe_db('the context account is the identity pair', (get_db) => {
	for (const credential of CREDENTIALS) {
		describe(credential.name, () => {
			test('REST, account-grain and actor-grain', async () => {
				const { test_app } = await create_app(get_db());
				for (const path of [ACCOUNT_KEYS_PATH, ACTOR_ACCOUNT_KEYS_PATH]) {
					const res = await test_app.app.request(path, { headers: credential.headers(test_app) });
					assert.strictEqual(res.status, 200, `${path}: ${await res.clone().text()}`);
					assert.deepStrictEqual((await res.json()).keys, IDENTITY_PAIR_KEYS, path);
				}
			});

			test('HTTP RPC, account-grain and actor-grain', async () => {
				const { test_app } = await create_app(get_db());
				for (const [method, params] of [
					[account_keys_action_spec.method, undefined],
					[actor_account_keys_action_spec.method, {}]
				] as const) {
					const res = await rpc_call({
						app: test_app.app,
						path: RPC_PATH,
						method,
						params,
						headers: credential.headers(test_app),
						suppress_default_origin: credential.no_origin
					});
					assert.ok(res.ok, `${method}: ${JSON.stringify(res)}`);
					assert.deepStrictEqual((res.result as any).keys, IDENTITY_PAIR_KEYS, method);
				}
			});

			test('WebSocket, account-grain and actor-grain', async () => {
				const { test_app, stub } = await create_app(get_db());
				for (const [method, params] of [
					[account_keys_action_spec.method, undefined],
					[actor_account_keys_action_spec.method, {}]
				] as const) {
					const frame = await ws_call(test_app, stub, credential.headers(test_app), method, params);
					assert.ok(frame.result, `${method}: ${JSON.stringify(frame)}`);
					assert.deepStrictEqual(frame.result.keys, IDENTITY_PAIR_KEYS, method);
				}
			});
		});
	}
});
