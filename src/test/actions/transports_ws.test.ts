/**
 * Tests for `FrontendWebsocketTransport` — verifies thin-adapter
 * behavior: delegation to `WebsocketRpcConnection.request` (with explicit
 * id, signal, queue=false), envelope translation around `Promise<R>` and
 * `ThrownJsonrpcError`, fail-fast when the connection isn't ready, and
 * inbound dispatch limited to server-pushed requests/notifications.
 *
 * @module
 */

import { describe, test, assert, vi } from 'vitest';
import { array, literal, number, string, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import {
	FrontendWebsocketTransport,
	create_message_too_large_error,
	type WebsocketRpcConnection
} from '#lib/actions/transports_ws.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import type {
	JsonrpcErrorResponse,
	JsonrpcRequest,
	JsonrpcNotification,
	JsonrpcRequestId
} from '#lib/http/jsonrpc.ts';
import { PEER_PING_METHOD, PEER_PROTOCOL_VERSION } from '#lib/actions/peer_ping.ts';
import { DEFAULT_WS_MAX_MESSAGE_BYTES } from '#lib/actions/transports.ts';
import { create_frontend_rpc_client } from '#lib/actions/frontend_rpc_client.ts';
import type { ActionSpecUnion } from '#lib/actions/action_spec.ts';

import {
	ForeignRpcError,
	SecondCopyThrownJsonrpcError
} from '../http/thrown_jsonrpc_error_helpers.ts';

interface RequestCall {
	method: string;
	params: unknown;
	options?: { signal?: AbortSignal; queue?: boolean; id?: JsonrpcRequestId };
}

const create_fake_connection = (
	options: {
		connected?: boolean;
		request_impl?: (call: RequestCall) => Promise<unknown>;
	} = {}
) => {
	const connected = options.connected ?? true;
	const request_calls: Array<RequestCall> = [];
	const sent_messages: Array<object> = [];
	let message_handler: ((event: MessageEvent) => void) | null = null;
	let error_handler: ((event: Event) => void) | null = null;

	const connection: WebsocketRpcConnection = {
		send: (data: object) => {
			sent_messages.push(data);
			return true;
		},
		get connected() {
			return connected;
		},
		will_reconnect: false,
		add_message_handler: (handler) => {
			message_handler = handler;
			return () => {
				if (message_handler === handler) message_handler = null;
			};
		},
		add_error_handler: (handler) => {
			error_handler = handler;
			return () => {
				if (error_handler === handler) error_handler = null;
			};
		},
		request: async (method, params, request_options) => {
			const call: RequestCall = { method, params, options: request_options };
			request_calls.push(call);
			if (options.request_impl) return options.request_impl(call);
			return null;
		}
	};

	return {
		connection,
		request_calls,
		sent_messages,
		fire_message: (data: unknown) => {
			message_handler?.({ data: JSON.stringify(data) } as MessageEvent);
		},
		fire_raw: (data: string) => {
			message_handler?.({ data } as MessageEvent);
		},
		fire_error: () => {
			error_handler?.(new Event('error'));
		}
	};
};

describe('FrontendWebsocketTransport max_message_bytes', () => {
	const MAX = 256;

	test('an oversized request is refused without reaching the connection', async () => {
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null, {
			max_message_bytes: MAX
		});
		const message: JsonrpcRequest = {
			jsonrpc: '2.0',
			id: 'big',
			method: 'upload',
			params: { content: 'x'.repeat(MAX) }
		};
		const size = new TextEncoder().encode(JSON.stringify(message)).byteLength;

		const response = await transport.send(message);

		assert.strictEqual(fake.request_calls.length, 0, 'never sent');
		assert.deepStrictEqual(response, {
			jsonrpc: '2.0',
			id: 'big',
			error: create_message_too_large_error(size, MAX)
		});
		const error = create_message_too_large_error(size, MAX);
		assert.strictEqual(error.code, JSONRPC_ERROR_CODES.invalid_request);
		assert.deepStrictEqual(error.data, { reason: 'payload_too_large' });
	});

	test('measures UTF-8 bytes, not string length', async () => {
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null, {
			max_message_bytes: MAX
		});
		// under MAX in characters, over it in bytes (3 bytes each)
		const params = { content: '€'.repeat(MAX / 3) };
		const response = await transport.send({ jsonrpc: '2.0', id: 1, method: 'm', params });
		assert.strictEqual(fake.request_calls.length, 0);
		assert.ok('error' in response);
	});

	test('a message within the limit is sent', async () => {
		const fake = create_fake_connection({ request_impl: async () => 'ok' });
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null, {
			max_message_bytes: MAX
		});
		const response = await transport.send({
			jsonrpc: '2.0',
			id: 2,
			method: 'm',
			params: { content: 'small' }
		});
		assert.strictEqual(fake.request_calls.length, 1);
		assert.deepStrictEqual(response, { jsonrpc: '2.0', id: 2, result: 'ok' });
	});

	test('an oversized notification is refused without being sent', async () => {
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null, {
			max_message_bytes: MAX
		});
		const notification: JsonrpcNotification = {
			jsonrpc: '2.0',
			method: 'note',
			params: { content: 'x'.repeat(MAX) }
		};
		const response = await transport.send(notification);
		assert.strictEqual(fake.sent_messages.length, 0);
		assert.ok(response && 'error' in response);
		assert.strictEqual(response.id, null);
		assert.deepStrictEqual(response.error.data, { reason: 'payload_too_large' });
	});

	test('defaults to DEFAULT_WS_MAX_MESSAGE_BYTES', async () => {
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);
		const response = await transport.send({
			jsonrpc: '2.0',
			id: 3,
			method: 'm',
			params: { content: 'x'.repeat(DEFAULT_WS_MAX_MESSAGE_BYTES) }
		});
		assert.strictEqual(fake.request_calls.length, 0);
		assert.ok('error' in response);
	});

	test('null skips the measurement', async () => {
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null, {
			max_message_bytes: null
		});
		await transport.send({
			jsonrpc: '2.0',
			id: 3,
			method: 'm',
			params: { content: 'x'.repeat(DEFAULT_WS_MAX_MESSAGE_BYTES) }
		});
		assert.strictEqual(fake.request_calls.length, 1);
	});

	test.each([undefined, null])(
		'a message that does not serialize answers internal_error, unsent, with a cap of %s',
		async (max_message_bytes) => {
			const fake = create_fake_connection();
			const transport = new FrontendWebsocketTransport(fake.connection, async () => null, {
				max_message_bytes
			});
			const params = { n: 1n };

			const response = (await transport.send({
				jsonrpc: '2.0',
				id: 'r',
				method: 'm',
				params
			})) as JsonrpcErrorResponse;
			assert.strictEqual(response.id, 'r');
			assert.strictEqual(response.error.code, JSONRPC_ERROR_CODES.internal_error);

			const notified = await transport.send({ jsonrpc: '2.0', method: 'm', params });
			assert.ok(notified);
			assert.isNull(notified.id);
			assert.strictEqual(notified.error.code, JSONRPC_ERROR_CODES.internal_error);

			assert.strictEqual(fake.request_calls.length, 0);
			assert.strictEqual(fake.sent_messages.length, 0);
		}
	);

	// `NaN` compares false against every size, so it would send any message
	test.each([NaN, Infinity, 1.5, -1])('refuses a cap of %s', (max_message_bytes) => {
		const fake = create_fake_connection();
		assert.throws(
			() =>
				new FrontendWebsocketTransport(fake.connection, async () => null, { max_message_bytes }),
			/max_message_bytes must be null or a safe integer 0 or more/
		);
	});
});

describe('FrontendWebsocketTransport', () => {
	test('request delegates to connection.request with peer id, signal, queue=false', async () => {
		const fake = create_fake_connection({
			request_impl: async () => ({ pong: true })
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const controller = new AbortController();
		const message: JsonrpcRequest = {
			jsonrpc: '2.0',
			id: 'peer-uuid-123',
			method: 'ping',
			params: { x: 1 }
		};
		const response = await transport.send(message, { signal: controller.signal });

		assert.strictEqual(fake.request_calls.length, 1);
		const call = fake.request_calls[0]!;
		assert.strictEqual(call.method, 'ping');
		assert.deepStrictEqual(call.params, { x: 1 });
		assert.strictEqual(call.options?.id, 'peer-uuid-123');
		assert.strictEqual(call.options?.signal, controller.signal);
		assert.strictEqual(call.options?.queue, false);

		assert.deepStrictEqual(response, {
			jsonrpc: '2.0',
			id: 'peer-uuid-123',
			result: { pong: true }
		});
	});

	test('queue=true forwards to connection.request and bypasses the disconnected fail-fast', async () => {
		const fake = create_fake_connection({
			connected: false,
			request_impl: async () => ({ pong: true })
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 7, method: 'ping', params: {} };
		const response = await transport.send(message, { queue: true });

		assert.strictEqual(fake.request_calls.length, 1);
		assert.strictEqual(fake.request_calls[0]!.options?.queue, true);
		assert.deepStrictEqual(response, { jsonrpc: '2.0', id: 7, result: { pong: true } });
	});

	test('queue=true forwards through to connection.request while connected', async () => {
		const fake = create_fake_connection({
			request_impl: async () => ({ pong: true })
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 9, method: 'ping', params: {} };
		const response = await transport.send(message, { queue: true });

		assert.strictEqual(fake.request_calls.length, 1);
		assert.strictEqual(fake.request_calls[0]!.options?.queue, true);
		assert.deepStrictEqual(response, { jsonrpc: '2.0', id: 9, result: { pong: true } });
	});

	test('queue=false preserves service_unavailable thrown by connection.request', async () => {
		// Request-side fail-fast lives on the connection
		// (FrontendWebsocketClient.request throws service_unavailable when
		// disconnected + queue=false). This test proves the transport
		// delegates and preserves the code verbatim instead of
		// short-circuiting at the transport boundary.
		const fake = create_fake_connection({
			connected: false,
			request_impl: async () => {
				throw new ThrownJsonrpcError(
					JSONRPC_ERROR_CODES.service_unavailable,
					'[socket] not connected (method=ping)'
				);
			}
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 8, method: 'ping', params: {} };
		const response = await transport.send(message, { queue: false });

		assert.ok('error' in response);
		const err = (response as { error: { code: number; message: string } }).error;
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.service_unavailable);
		assert.match(err.message, /not connected/i);
		// Transport delegated to the connection — request_calls was incremented
		// before the throw landed in the catch block.
		assert.strictEqual(fake.request_calls.length, 1);
	});

	test('request wraps ThrownJsonrpcError into JsonrpcErrorResponse envelope', async () => {
		const fake = create_fake_connection({
			request_impl: async () => {
				throw new ThrownJsonrpcError(-32602, 'invalid params', { field: 'x' });
			}
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 1, method: 'echo', params: {} };
		const response = await transport.send(message);

		assert.deepStrictEqual(response, {
			jsonrpc: '2.0',
			id: 1,
			error: { code: -32602, message: 'invalid params', data: { field: 'x' } }
		});
	});

	test('request wraps a ThrownJsonrpcError from a second fuz_app copy verbatim', async () => {
		const fake = create_fake_connection({
			request_impl: async () => {
				throw new SecondCopyThrownJsonrpcError(-32602, 'invalid params', { field: 'x' });
			}
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 1, method: 'echo', params: {} };
		const response = await transport.send(message);

		assert.deepStrictEqual(response, {
			jsonrpc: '2.0',
			id: 1,
			error: { code: -32602, message: 'invalid params', data: { field: 'x' } }
		});
	});

	test('request wraps a foreign error class carrying a JSON-RPC code as internal_error', async () => {
		const fake = create_fake_connection({
			request_impl: async () => {
				throw new ForeignRpcError(-32602, 'invalid params', { secret: 'x' });
			}
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 1, method: 'echo', params: {} };
		const response = await transport.send(message);

		assert.ok('error' in response, 'expected error envelope');
		const { error } = response as JsonrpcErrorResponse;
		assert.strictEqual(error.code, JSONRPC_ERROR_CODES.internal_error);
		assert.isUndefined(error.data);
	});

	test('request wraps unknown errors into internal_error envelope', async () => {
		const fake = create_fake_connection({
			request_impl: async () => {
				throw new Error('boom');
			}
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 2, method: 'echo', params: {} };
		const response = await transport.send(message);

		assert.ok('error' in response, 'expected error envelope');
		assert.strictEqual(response.id, 2);
		assert.match((response as { error: { message: string } }).error.message, /boom/);
	});

	test('default queue (false) preserves service_unavailable from connection.request', async () => {
		const fake = create_fake_connection({
			connected: false,
			request_impl: async () => {
				throw new ThrownJsonrpcError(
					JSONRPC_ERROR_CODES.service_unavailable,
					'[socket] not connected (method=ping)'
				);
			}
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 3, method: 'ping', params: {} };
		const response = await transport.send(message);

		assert.ok('error' in response, 'expected error envelope');
		const err = (response as { error: { code: number; message: string } }).error;
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.service_unavailable);
		assert.match(err.message, /not connected/i);
	});

	test('queue_overflow from connection.request flows through transport catch-block', async () => {
		// Another client-side code the transport can't invent — the connection
		// decides when to reject with queue_overflow. Transport preserves the
		// code verbatim so the caller can distinguish "buffer full" from
		// "service down" in the envelope they observe.
		const fake = create_fake_connection({
			connected: false,
			request_impl: async () => {
				throw new ThrownJsonrpcError(
					JSONRPC_ERROR_CODES.queue_overflow,
					'[socket] request queue overflow (method=ping, max=100)'
				);
			}
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 4, method: 'ping', params: {} };
		const response = await transport.send(message, { queue: true });

		assert.ok('error' in response);
		const err = (response as { error: { code: number; message: string } }).error;
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.queue_overflow);
		assert.match(err.message, /queue overflow/);
	});

	test('request_cancelled from connection.request flows through transport catch-block', async () => {
		const fake = create_fake_connection({
			request_impl: (call) =>
				new Promise((_, reject) => {
					call.options?.signal?.addEventListener('abort', () => {
						reject(
							new ThrownJsonrpcError(
								JSONRPC_ERROR_CODES.request_cancelled,
								'[socket] request aborted (method=long_running)'
							)
						);
					});
				})
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const controller = new AbortController();
		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 5, method: 'long_running', params: {} };
		const send_promise = transport.send(message, { signal: controller.signal });

		await Promise.resolve();
		controller.abort();

		const response = await send_promise;
		assert.ok('error' in response);
		const err = (response as { error: { code: number; message: string } }).error;
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.request_cancelled);
		assert.match(err.message, /aborted/i);
	});

	test('mid-flight abort rejects connection.request and produces an error envelope', async () => {
		const fake = create_fake_connection({
			request_impl: (call) =>
				new Promise((_, reject) => {
					call.options?.signal?.addEventListener('abort', () => {
						reject(new Error('request aborted'));
					});
				})
		});
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const controller = new AbortController();
		const message: JsonrpcRequest = { jsonrpc: '2.0', id: 42, method: 'long_running', params: {} };
		const send_promise = transport.send(message, { signal: controller.signal });

		// Let send() clear the is_ready guard and register the signal listener
		// inside the fake's request_impl before we abort.
		await Promise.resolve();
		controller.abort();

		const response = await send_promise;
		assert.ok('error' in response, 'expected error envelope');
		assert.strictEqual(response.id, 42);
		assert.match((response as { error: { message: string } }).error.message, /aborted/i);
	});

	test('queue=true does not bypass fail-fast for notifications when disconnected', async () => {
		const fake = create_fake_connection({ connected: false });
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const notification: JsonrpcNotification = {
			jsonrpc: '2.0',
			method: 'progress',
			params: { pct: 10 }
		};
		const response = await transport.send(notification, { queue: true });

		assert.ok(response && 'error' in response, 'expected service_unavailable envelope');
		assert.match((response as { error: { message: string } }).error.message, /not connected/i);
		assert.strictEqual(fake.sent_messages.length, 0, 'notification must not be silently dropped');
		assert.strictEqual(fake.request_calls.length, 0);
	});

	test('queue=true notification while connected still uses connection.send', async () => {
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const notification: JsonrpcNotification = {
			jsonrpc: '2.0',
			method: 'progress',
			params: { pct: 50 }
		};
		const response = await transport.send(notification, { queue: true });

		assert.isNull(response);
		assert.strictEqual(fake.request_calls.length, 0, 'notifications never hit connection.request');
		assert.deepStrictEqual(fake.sent_messages, [notification]);
	});

	test('notification path uses connection.send, not connection.request', async () => {
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		const notification: JsonrpcNotification = {
			jsonrpc: '2.0',
			method: 'cancel',
			params: { request_id: 1 }
		};
		const response = await transport.send(notification);

		assert.isNull(response);
		assert.strictEqual(fake.request_calls.length, 0);
		assert.deepStrictEqual(fake.sent_messages, [notification]);
	});

	test('inbound dispatch routes server-pushed requests/notifications only', async () => {
		const received: Array<unknown> = [];
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async (data) => {
			received.push(data);
			return null;
		});

		// Inbound notification — should be received.
		fake.fire_message({ jsonrpc: '2.0', method: 'progress', params: { pct: 50 } });
		// Inbound request — should be received.
		fake.fire_message({ jsonrpc: '2.0', id: 99, method: 'server_request', params: {} });
		// Response to a request we sent — should be IGNORED (client owns it).
		fake.fire_message({ jsonrpc: '2.0', id: 1, result: { ok: true } });
		// Error response — also ignored.
		fake.fire_message({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'oops' } });

		// Microtask drain.
		await Promise.resolve();
		await Promise.resolve();

		assert.strictEqual(received.length, 2);
		transport.dispose();
	});
});

describe('FrontendWebsocketTransport server→client receive', () => {
	test('answers an inbound peer/ping over the same socket without dispatching to receive', async () => {
		const received: Array<unknown> = [];
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async (data) => {
			received.push(data);
			return null;
		});

		fake.fire_message({
			jsonrpc: '2.0',
			id: 's1',
			method: PEER_PING_METHOD,
			params: { nonce: 42 }
		});
		await Promise.resolve();

		assert.deepStrictEqual(fake.sent_messages, [
			{ jsonrpc: '2.0', id: 's1', result: { nonce: 42, protocol_version: PEER_PROTOCOL_VERSION } }
		]);
		assert.strictEqual(
			received.length,
			0,
			'peer/ping is answered directly, never routed to receive'
		);
		transport.dispose();
	});

	test('peer/ping with malformed params echoes nonce 0 (server then surfaces a nonce mismatch)', async () => {
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		fake.fire_message({ jsonrpc: '2.0', id: 's2', method: PEER_PING_METHOD, params: {} });
		await Promise.resolve();

		assert.deepStrictEqual(fake.sent_messages, [
			{ jsonrpc: '2.0', id: 's2', result: { nonce: 0, protocol_version: PEER_PROTOCOL_VERSION } }
		]);
		transport.dispose();
	});

	test.each([null, {}, true])(
		'hands a peer/ping whose id is %j to receive, which answers for it',
		async (id) => {
			const received: Array<unknown> = [];
			const refusal = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'refused' } };
			const fake = create_fake_connection();
			const transport = new FrontendWebsocketTransport(fake.connection, async (data) => {
				received.push(data);
				return refusal;
			});
			const ping = { jsonrpc: '2.0', id, method: PEER_PING_METHOD, params: { nonce: 42 } };

			fake.fire_message(ping);
			await Promise.resolve();
			await Promise.resolve();

			assert.deepStrictEqual(received, [ping]);
			assert.deepStrictEqual(fake.sent_messages, [refusal]);
			transport.dispose();
		}
	);

	test('sends a consumer-handled server request response back over the socket', async () => {
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async (data) => {
			// A consumer responder produces a response envelope for the inbound request.
			const id = (data as { id: JsonrpcRequestId }).id;
			return { jsonrpc: '2.0', id, result: { handled: true } };
		});

		fake.fire_message({ jsonrpc: '2.0', id: 7, method: 'server_request', params: {} });
		await Promise.resolve();
		await Promise.resolve();

		assert.deepStrictEqual(fake.sent_messages, [
			{ jsonrpc: '2.0', id: 7, result: { handled: true } }
		]);
		transport.dispose();
	});

	test('a receive returning null sends nothing back (notification-style handling)', async () => {
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null);

		fake.fire_message({ jsonrpc: '2.0', id: 8, method: 'server_request', params: {} });
		await Promise.resolve();
		await Promise.resolve();

		assert.strictEqual(fake.sent_messages.length, 0, 'no reply when the peer produced none');
		transport.dispose();
	});
});

describe('FrontendWebsocketTransport non-object results', () => {
	test('null, primitive, and array results pass through as-is', async () => {
		for (const result of [null, 0, 'text', false, [1, 2], []]) {
			const fake = create_fake_connection({ request_impl: async () => result });
			const transport = new FrontendWebsocketTransport(fake.connection, async () => null);
			const response = await transport.send({ jsonrpc: '2.0', id: 'r', method: 'm' });
			assert.deepStrictEqual(response, { jsonrpc: '2.0', id: 'r', result }, JSON.stringify(result));
		}
	});

	const make_spec = (method: string, output: AnySchema) =>
		({
			method,
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'none', actor: 'none' },
			side_effects: true,
			input: literal(null),
			output,
			async: true,
			description: method
		}) satisfies ActionSpecUnion;

	const specs = [
		make_spec('returns_null', literal(null)),
		make_spec('returns_number', number),
		make_spec('returns_array', array(string))
	];
	const results: Record<string, unknown> = {
		returns_null: null,
		returns_number: 42,
		returns_array: ['a', 'b']
	};

	test('create_rpc_client over the WS transport validates and returns them', async () => {
		const fake = create_fake_connection({
			request_impl: async (call) => results[call.method]
		});
		const { api_result } = create_frontend_rpc_client<Record<string, (input?: unknown) => any>>({
			specs,
			transports: [new FrontendWebsocketTransport(fake.connection, async () => null)]
		});
		for (const [method, expected] of Object.entries(results)) {
			const result = await api_result[method]!(null);
			assert.ok(result.ok, `${method}: ${JSON.stringify(result)}`);
			assert.deepStrictEqual(result.value, expected, method);
		}
	});
});

describe('FrontendWebsocketTransport log', () => {
	test('a connection error goes to debug and an unreadable frame to error', () => {
		const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
		const fake = create_fake_connection();
		const transport = new FrontendWebsocketTransport(fake.connection, async () => null, { log });

		// one fires on every failed reconnect
		fake.fire_error();
		fake.fire_error();
		assert.strictEqual(log.debug.mock.calls.length, 2);
		assert.strictEqual(log.error.mock.calls.length, 0);

		fake.fire_raw('{not json');
		assert.strictEqual(log.error.mock.calls.length, 1);
		assert.include(String(log.error.mock.calls[0]![0]), 'error parsing WebSocket message');
		transport.dispose();
	});

	test('unset, a connection error stays off the console; null silences everything', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const fake = create_fake_connection();
			const transport = new FrontendWebsocketTransport(fake.connection, async () => null);
			fake.fire_error();
			assert.strictEqual(error.mock.calls.length, 0);
			transport.dispose();

			const silent = create_fake_connection();
			const silent_transport = new FrontendWebsocketTransport(silent.connection, async () => null, {
				log: null
			});
			silent.fire_raw('{not json');
			assert.strictEqual(error.mock.calls.length, 0);
			silent_transport.dispose();
		} finally {
			error.mockRestore();
		}
	});

	test('create_frontend_rpc_client hands the transport its log', () => {
		const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
		const fake = create_fake_connection();
		create_frontend_rpc_client({ specs: [], ws: { client: fake.connection }, log });
		fake.fire_raw('{not json');
		assert.strictEqual(log.error.mock.calls.length, 1);
	});
});
