/**
 * Tests for `request_over_ws_client`, the `WsClient.request` both drivers run:
 * the id generated when omitted, an error frame rejected as a
 * `ThrownJsonrpcError` carrying its `code` and `data`, and an old
 * `request(id, method, params)` call refused at compile time and at runtime.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import { heartbeat_action, heartbeat_action_spec } from '#lib/actions/heartbeat.ts';
import { create_ws_test_harness } from '#lib/testing/ws_round_trip.ts';
import { request_over_ws_client, type WsClient } from '#lib/testing/transports/ws_client.ts';

/** A client whose every request is answered by `answer`, recording what it sent. */
const create_fake_client = (answer: (id: unknown) => unknown) => {
	const sent: Array<{ id?: unknown; method?: unknown; params?: unknown }> = [];
	const client: Pick<WsClient, 'send' | 'wait_for'> = {
		send: async (message) => {
			sent.push(message as never);
		},
		wait_for: async () => answer(sent.at(-1)?.id) as never
	};
	return { client, sent };
};

describe('request_over_ws_client', () => {
	test('an omitted id is generated, unique per request', async () => {
		const { client, sent } = create_fake_client((id) => ({ jsonrpc: '2.0', id, result: 1 }));
		await request_over_ws_client(client, 'heartbeat', {});
		await request_over_ws_client(client, 'heartbeat', {});
		await request_over_ws_client(client, 'heartbeat', {}, { id: 'mine' });
		assert.strictEqual(typeof sent[0]!.id, 'string');
		assert.notStrictEqual(sent[0]!.id, sent[1]!.id);
		assert.strictEqual(sent[2]!.id, 'mine');
	});

	test('an error frame rejects as a ThrownJsonrpcError carrying its code and data', async () => {
		const { client } = create_fake_client((id) => ({
			jsonrpc: '2.0',
			id,
			error: { code: JSONRPC_ERROR_CODES.conflict, message: 'full', data: { reason: 'x' } }
		}));
		const error = await request_over_ws_client(client, 'room_join', {}, { id: 7 }).then(
			() => null,
			(e: unknown) => e
		);
		assert.ok(error instanceof ThrownJsonrpcError);
		assert.ok(error instanceof Error);
		assert.strictEqual(error.code, JSONRPC_ERROR_CODES.conflict);
		assert.deepEqual(error.data, { reason: 'x' });
		assert.strictEqual(
			error.message,
			`rpc #7 failed: [${JSONRPC_ERROR_CODES.conflict}] full data={"reason":"x"}`
		);
	});

	test('an old request(id, method, params) call is refused before anything is sent', async () => {
		const { client, sent } = create_fake_client(() => assert.fail('nothing is answered'));
		for (const params of ['ping', 1]) {
			const error = await request_over_ws_client(client, '_warmup', params as never).then(
				() => null,
				(e: unknown) => e
			);
			assert.ok(error instanceof Error);
			assert.strictEqual(
				error.message,
				`request(method, params, options): params is a ${typeof params} — an old request(id, method, params) call?`
			);
		}
		assert.deepEqual(sent, []);
	});

	test('the harness client refuses an old-form call at compile time and at runtime', async () => {
		const harness = create_ws_test_harness({ actions: [heartbeat_action] });
		const client = await harness.connect();
		try {
			// @ts-expect-error - a method name as the params is an old request(id, method, params) call
			await client.request('_warmup', heartbeat_action_spec.method, undefined);
			assert.fail('expected the old-form call to throw');
		} catch (error) {
			assert.ok(error instanceof Error);
			assert.match(
				error.message,
				/params is a string — an old request\(id, method, params\) call\?$/
			);
		}
		assert.deepStrictEqual(await client.request(heartbeat_action_spec.method, undefined), {});
		await client.close();
	});
});
