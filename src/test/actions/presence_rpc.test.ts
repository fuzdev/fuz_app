/**
 * Tests for `actions/presence_rpc.ts` — `create_presence_rpc`, the presence
 * verbs over a socket's `request`, and the presence notifications' handler
 * map. The shared call (`create_ws_rpc_call`) is covered once, in
 * `room_rpc.test.ts`; these hold each verb to its method and output schema.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { create_uuid } from '#lib/primitive_schemas.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import {
	ERROR_PRESENCE_WATCH_LIMIT,
	PRESENCE_NOTIFICATION_METHODS,
	presence_notification_action_specs
} from '#lib/actions/presence_action_specs.ts';
import {
	create_presence_rpc,
	is_presence_notification_method,
	to_presence_notification_handlers
} from '#lib/actions/presence_rpc.ts';
import type { WsRequestSocket } from '#lib/actions/ws_request_rpc.ts';

const create_socket = (respond: (method: string, params: unknown) => unknown) => {
	const requests: Array<{ method: string; params: unknown; options: unknown }> = [];
	const socket: WsRequestSocket & { connected: boolean; ws: object | null } = {
		connected: true,
		ws: {},
		request: async (method, params, options) => {
			requests.push({ method, params, options });
			return respond(method, params);
		}
	};
	return { socket, requests };
};

describe('create_presence_rpc', () => {
	test('each verb is one unqueued request of its method, its answer parsed', async () => {
		const actor_id = create_uuid();
		const { socket, requests } = create_socket((method, params) => {
			const { set_ids } = params as { set_ids: Array<string> };
			return method === 'presence_watch'
				? { snapshots: set_ids.map((set_id) => ({ set_id, seq: 3, members: [{ actor_id }] })) }
				: { set_ids, newer: true };
		});
		const rpc = create_presence_rpc(socket);
		const watched = await rpc.presence_watch({ set_ids: ['a'] });
		assert.ok(watched.ok);
		assert.deepEqual(watched.value, {
			snapshots: [{ set_id: 'a', seq: 3, members: [{ actor_id }] }]
		});
		for (const verb of ['presence_unwatch', 'presence_hold', 'presence_release'] as const) {
			const result = await rpc[verb]({ set_ids: ['a', 'b'] });
			assert.ok(result.ok, verb);
			assert.deepEqual(result.value, { set_ids: ['a', 'b'] }, verb);
		}
		assert.deepEqual(
			requests.map((r) => [r.method, r.options]),
			[
				['presence_watch', { queue: false }],
				['presence_unwatch', { queue: false }],
				['presence_hold', { queue: false }],
				['presence_release', { queue: false }]
			]
		);
	});

	test('a refusal keeps its code and data', async () => {
		const { socket } = create_socket(() => {
			throw new ThrownJsonrpcError(JSONRPC_ERROR_CODES.conflict, 'limit', {
				reason: ERROR_PRESENCE_WATCH_LIMIT
			});
		});
		const result = await create_presence_rpc(socket).presence_watch({ set_ids: ['a'] });
		assert.ok(!result.ok);
		assert.strictEqual(result.error.code, JSONRPC_ERROR_CODES.conflict);
		assert.deepEqual(result.error.data, { reason: ERROR_PRESENCE_WATCH_LIMIT });
	});

	test('an answer off its schema is an internal_error', async () => {
		const { socket } = create_socket(() => ({ set_ids: 'a' }));
		const result = await create_presence_rpc(socket).presence_hold({ set_ids: ['a'] });
		assert.ok(!result.ok);
		assert.strictEqual(result.error.code, JSONRPC_ERROR_CODES.internal_error);
		assert.include(result.error.message, 'presence_hold');
	});

	test('the connection is the open socket, else null', () => {
		const { socket } = create_socket(() => null);
		const rpc = create_presence_rpc(socket);
		assert.strictEqual(rpc.connection, socket.ws);
		socket.connected = false;
		assert.isNull(rpc.connection);
	});
});

describe('the presence notifications', () => {
	test('PRESENCE_NOTIFICATION_METHODS is the notification specs’ methods, in order', () => {
		assert.deepEqual(
			[...PRESENCE_NOTIFICATION_METHODS],
			presence_notification_action_specs.map((spec) => spec.method)
		);
	});

	test('is_presence_notification_method knows each and nothing else', () => {
		for (const method of PRESENCE_NOTIFICATION_METHODS) {
			assert.ok(is_presence_notification_method(method));
		}
		assert.ok(!is_presence_notification_method('presence_watch'));
		assert.ok(!is_presence_notification_method('room_member_joined'));
	});

	test('to_presence_notification_handlers hands each notification’s params to receive', () => {
		const heard: Array<[string, unknown]> = [];
		const handlers = to_presence_notification_handlers((method, params) =>
			heard.push([method, params])
		);
		assert.deepEqual(Object.keys(handlers), [...PRESENCE_NOTIFICATION_METHODS]);
		for (const method of PRESENCE_NOTIFICATION_METHODS) {
			handlers[method].receive({ data: { input: { method } } });
		}
		assert.deepEqual(
			heard,
			PRESENCE_NOTIFICATION_METHODS.map((method) => [method, { method }])
		);
	});
});
