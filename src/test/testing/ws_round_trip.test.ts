/**
 * Tests for `create_ws_test_harness`'s `on_request`: a server-initiated request
 * is answered as `create_ws_transport` answers it, from `on_socket_open` on and
 * until the socket closes.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';

import type { Uuid } from '#lib/primitive_schemas.ts';
import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import type { PeerRequestOutcome } from '#lib/actions/peer_request.ts';
import { heartbeat_action } from '#lib/actions/heartbeat.ts';
import { create_ws_test_harness } from '#lib/testing/ws_round_trip.ts';
import type { WsResponderOutcome } from '#lib/testing/transports/ws_client.ts';

describe('create_ws_test_harness on_request', () => {
	test('answers a request that on_socket_open starts without awaiting', async () => {
		const registry = new ConnectionRegistry();
		let outcome: Promise<PeerRequestOutcome> | undefined;
		const harness = create_ws_test_harness({
			actions: [heartbeat_action],
			registry,
			on_request: () => ({ result: { answered: true } }),
			on_socket_open: ({ connection_id }) => {
				outcome = registry.request_connection(connection_id, 'test/ask', {}, { timeout_ms: 200 });
			}
		});
		const client = await harness.connect();
		assert.deepStrictEqual(await outcome, { ok: true, value: { answered: true } });
		await client.close();
	});

	test('drops a reply the responder settles after the socket closed', async () => {
		const registry = new ConnectionRegistry();
		let connection_id: Uuid | undefined;
		let answer: ((outcome: WsResponderOutcome) => void) | undefined;
		const harness = create_ws_test_harness({
			actions: [heartbeat_action],
			registry,
			on_request: () => new Promise((resolve) => (answer = resolve)),
			on_socket_open: (ctx) => {
				connection_id = ctx.connection_id;
			}
		});
		const client = await harness.connect();
		const outcome = registry.request_connection(connection_id!, 'test/ask', {});
		await client.close();
		assert.deepStrictEqual(await outcome, { ok: false, error: { kind: 'connection_gone' } });

		const rejections: Array<unknown> = [];
		const on_rejection = (reason: unknown): void => {
			rejections.push(reason);
		};
		process.on('unhandledRejection', on_rejection);
		try {
			assert.ok(answer, 'the responder was called');
			answer({ result: {} });
			await wait(20); // `unhandledRejection` fires after the microtasks drain
		} finally {
			process.off('unhandledRejection', on_rejection);
		}
		assert.deepStrictEqual(rejections, []);
	});
});
