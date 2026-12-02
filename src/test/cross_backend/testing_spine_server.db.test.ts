/**
 * The TS spine binary's app, built with the Node runtime adapter, mounts its
 * WebSocket endpoint through `create_app_server`'s `ws_endpoints` auto-mount —
 * so the endpoint is on the generated surface, which passes the structural
 * invariants.
 *
 * In-process: builds the same app `testing_spine_server_node.ts` serves (real
 * `ws` server preparation, in-memory pglet) without binding a port. The
 * spawned binaries' WS behavior is covered by the cross-backend suites.
 *
 * With `FUZ_ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS` set, the app assembles its
 * per-method budget on `ACTION_METHOD_RATE_LIMIT_METHOD` (the assembly check
 * passes) and sheds the call past it.
 *
 * @module
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, test } from 'vitest';

import { create_node_runtime } from '#lib/runtime/node.ts';
import { default_test_cookie_keys } from '#lib/testing/cross_backend/default_secrets.ts';
import { create_node_testing_adapter } from '#lib/testing/cross_backend/testing_server_node.ts';
import {
	assert_rpc_method_descriptions_present,
	assert_surface_invariants,
	assert_ws_endpoints_include_protocol_actions,
	assert_ws_method_descriptions_present,
	assert_ws_notifications_have_null_auth
} from '#lib/testing/surface_invariants.ts';
import {
	ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS_ENV,
	ACTION_METHOD_RATE_LIMIT_METHOD,
	ACTION_RATE_LIMIT_ENABLED_ENV,
	ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV,
	SPINE_ROLE_GATED_WS_PATH,
	SPINE_ROLE_GATED_WS_ROLES,
	SPINE_RPC_PATH,
	SPINE_WS_PATH
} from '#lib/testing/cross_backend/spine_surface_constants.ts';

import { build_spine_app } from './testing_spine_server.ts';

const SPINE_ENV: Record<string, string> = {
	NODE_ENV: 'development',
	HOST: 'localhost',
	DATABASE_URL: 'memory://',
	SECRET_FUZ_COOKIE_KEYS: default_test_cookie_keys,
	FUZ_ALLOWED_ORIGINS: 'http://localhost:*',
	FUZ_ALLOW_ORIGIN_WILDCARDS: 'true'
};

test('the Node-built spine surface lists its WS endpoints and passes the surface invariants', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'fuz_app_spine_surface_'));
	const runtime = { ...create_node_runtime([]), env_get: (name: string) => SPINE_ENV[name] };
	const adapter = create_node_testing_adapter();
	const built = await build_spine_app({
		runtime,
		get_connection_ip: adapter.get_connection_ip,
		daemon_token_path: join(dir, 'run', 'daemon_token'),
		prepare_websocket: (options) => adapter.prepare_websocket(options)
	});
	try {
		const ws_paths = built.surface.ws_endpoints.map((endpoint) => endpoint.path);
		assert.deepStrictEqual(ws_paths, [SPINE_WS_PATH, SPINE_ROLE_GATED_WS_PATH]);
		const gated = built.surface.ws_endpoints.find((e) => e.path === SPINE_ROLE_GATED_WS_PATH);
		assert.ok(gated);
		assert.deepStrictEqual(gated.required_roles, SPINE_ROLE_GATED_WS_ROLES);
		assert_surface_invariants(built.surface);
		// the RPC/WS bundle minus `assert_no_testing_methods`: the binary
		// live-mounts the `_testing_*` backdoors on its RPC and WS endpoints by design
		assert_rpc_method_descriptions_present(built.surface);
		assert_ws_method_descriptions_present(built.surface);
		assert_ws_endpoints_include_protocol_actions(built.surface);
		assert_ws_notifications_have_null_auth(built.surface);
	} finally {
		await built.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test('the method budget knob stacks a budget on its method', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'fuz_app_spine_method_budget_'));
	const env: Record<string, string> = {
		...SPINE_ENV,
		[ACTION_RATE_LIMIT_ENABLED_ENV]: 'true',
		[ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV]: '4',
		[ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS_ENV]: '2'
	};
	const runtime = { ...create_node_runtime([]), env_get: (name: string) => env[name] };
	const adapter = create_node_testing_adapter();
	const built = await build_spine_app({
		runtime,
		// `app.request` carries no socket for the adapter to read
		get_connection_ip: () => '127.0.0.1',
		daemon_token_path: join(dir, 'run', 'daemon_token'),
		prepare_websocket: (options) => adapter.prepare_websocket(options)
	});
	try {
		const send = () =>
			built.app.request(`http://localhost${SPINE_RPC_PATH}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					method: ACTION_METHOD_RATE_LIMIT_METHOD,
					params: { not_a_param: true }
				})
			});
		// malformed params are charged ahead of validation
		assert.strictEqual((await send()).status, 400);
		assert.strictEqual((await send()).status, 400);
		assert.strictEqual(
			(await send()).status,
			429,
			'the method budget of 2 refuses, under the class cap of 4'
		);
	} finally {
		await built.close();
		await rm(dir, { recursive: true, force: true });
	}
});
