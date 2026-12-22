// @vitest-environment jsdom

/**
 * Tests for `FrontendWebsocketClient` — reactive WebSocket client with
 * auto-reconnect and session-revocation handling: connecting, sending, and the
 * handlers. Reconnects and closes are in `socket.svelte.reconnect.test.ts`,
 * `request()` and its queue in `socket.svelte.request.test.ts`, and the
 * heartbeat in `socket.svelte.heartbeat.test.ts`.
 *
 * Replaces `globalThis.WebSocket` with `MockWebSocket` (`install_mock_websocket`) to drive events
 * programmatically.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';
import { object, string } from '@fuzdev/fuz_schema/schema.ts';

vi.mock('esm-env', () => ({ BROWSER: true, DEV: true, NODE: true }));

import {
	FrontendWebsocketClient,
	DEFAULT_CLOSE_CODE,
	DEFAULT_RECONNECT_DELAY,
	DEFAULT_RECONNECT_DELAY_MAX,
	DEFAULT_BACKOFF_FACTOR,
	socket_status_to_async_status
} from '#lib/actions/socket.svelte.ts';
import { WS_CLOSE_CONNECTION_LIMIT, WS_CLOSE_PERMISSION_REVOKED } from '#lib/actions/transports.ts';
import { create_frontend_rpc_client } from '#lib/actions/frontend_rpc_client.ts';
import type { ActionSpecUnion } from '#lib/actions/action_spec.ts';
import {
	install_mock_websocket,
	MockWebSocket,
	type MockWebSocketInstall
} from '#lib/testing/mock_websocket.ts';

import { TEST_URL } from './socket_test_helpers.ts';

let sockets: MockWebSocketInstall;

const last_ws = (): MockWebSocket => sockets.last();

beforeEach(() => {
	sockets = install_mock_websocket();
});

afterEach(() => {
	sockets.restore();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('constants', () => {
	test('default values', () => {
		assert.strictEqual(DEFAULT_CLOSE_CODE, 1000);
		assert.strictEqual(DEFAULT_RECONNECT_DELAY, 1000);
		assert.strictEqual(DEFAULT_RECONNECT_DELAY_MAX, 10000);
		assert.strictEqual(DEFAULT_BACKOFF_FACTOR, 1.5);
	});
});

describe('constructor', () => {
	test('initial state with defaults', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		assert.strictEqual(client.url, TEST_URL);
		assert.strictEqual(client.status, 'initial');
		assert.strictEqual(client.connected, false);
		assert.strictEqual(client.revoked, false);
		assert.isNull(client.ws);
		assert.strictEqual(client.reconnect_count, 0);
		assert.strictEqual(client.current_reconnect_delay, 0);
		assert.isNull(client.last_connect_time);
		assert.isNull(client.last_close_time);
		assert.isNull(client.last_close_code);
		assert.isNull(client.last_close_reason);
	});

	test('reconnect: true uses defaults (same as omitting)', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: true });
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');
		assert.strictEqual(client.current_reconnect_delay, DEFAULT_RECONNECT_DELAY);
	});

	test('does not open socket on construction', () => {
		// eslint-disable-next-line no-new
		new FrontendWebsocketClient(TEST_URL);
		assert.strictEqual(sockets.instances.length, 0);
	});
});

describe('connect', () => {
	test('opens a WebSocket with the provided URL', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();

		assert.strictEqual(sockets.instances.length, 1);
		assert.strictEqual(last_ws().url, TEST_URL);
		assert.strictEqual(client.status, 'connecting');
		assert.strictEqual(client.ws, last_ws() as unknown as WebSocket);
	});

	test('status transitions to connected on open event', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		assert.strictEqual(client.status, 'connected');
		assert.strictEqual(client.connected, true);
		assert.strictEqual(client.reconnect_count, 0);
		assert.strictEqual(client.current_reconnect_delay, 0);
		assert.ok(typeof client.last_connect_time === 'number');
	});

	test('closes prior socket on reconnect-via-connect', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		const first = last_ws();
		const removeSpy = vi.spyOn(first, 'removeEventListener');

		client.connect();
		assert.strictEqual(sockets.instances.length, 2);
		assert.notStrictEqual(last_ws(), first);
		// prior live socket is closed with normal-closure to prevent a leak
		assert.strictEqual(first.close_code, DEFAULT_CLOSE_CODE);
		assert.ok(removeSpy.mock.calls.length >= 4, 'should remove open/close/error/message listeners');

		// messages on the old socket no longer reach the client
		const handler = vi.fn();
		client.add_message_handler(handler);
		first.fire_message('stale');
		assert.strictEqual(handler.mock.calls.length, 0);
	});

	test('constructor failure transitions to closed and schedules reconnect', () => {
		vi.useFakeTimers();
		sockets.throw_on_construct = true;
		const log = { error: vi.fn() } as any;
		const client = new FrontendWebsocketClient(TEST_URL, { log });

		client.connect();

		// ws is null, status flips past 'closed' into 'reconnecting' via #schedule_reconnect
		assert.isNull(client.ws);
		assert.strictEqual(client.status, 'reconnecting');
		assert.strictEqual(client.reconnect_count, 1);
		assert.strictEqual(client.current_reconnect_delay, DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(log.error.mock.calls.length, 1);

		// recover on next timer tick
		sockets.throw_on_construct = false;
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(sockets.instances.length, 1);
		assert.strictEqual(client.status, 'connecting');
	});

	test('repeated construct failures grow the backoff', () => {
		vi.useFakeTimers();
		sockets.throw_on_construct = true;
		const log = { error: vi.fn() } as any;
		const client = new FrontendWebsocketClient(TEST_URL, { log });

		// attempt 1
		client.connect();
		assert.strictEqual(client.reconnect_count, 1);
		assert.strictEqual(client.current_reconnect_delay, DEFAULT_RECONNECT_DELAY);

		// attempt 2 — the scheduled timer fires, construct throws again, next backoff
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(client.reconnect_count, 2);
		assert.strictEqual(
			client.current_reconnect_delay,
			Math.round(DEFAULT_RECONNECT_DELAY * DEFAULT_BACKOFF_FACTOR)
		);

		// attempt 3 — advance by the current delay (not the base), count bumps again
		vi.advanceTimersByTime(client.current_reconnect_delay);
		assert.strictEqual(client.reconnect_count, 3);
		assert.strictEqual(
			client.current_reconnect_delay,
			Math.round(DEFAULT_RECONNECT_DELAY * DEFAULT_BACKOFF_FACTOR ** 2)
		);

		// still no sockets constructed (all throws)
		assert.strictEqual(sockets.instances.length, 0);
		assert.strictEqual(log.error.mock.calls.length, 3);
	});
});

describe('disconnect', () => {
	test('closes socket with default close code and sets status', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		const ws = last_ws();

		client.disconnect();

		assert.strictEqual(ws.close_code, DEFAULT_CLOSE_CODE);
		assert.strictEqual(client.status, 'closed');
		assert.isNull(client.ws);
	});

	test('passes custom close code through', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		const ws = last_ws();

		client.disconnect(4000);
		assert.strictEqual(ws.close_code, 4000);
	});

	test('accepts the boundary codes a browser accepts', () => {
		for (const code of [1000, 3000, 4999]) {
			const client = new FrontendWebsocketClient(TEST_URL);
			client.connect();
			last_ws().fire_open();
			const ws = last_ws();

			client.disconnect(code);
			assert.strictEqual(ws.close_code, code);
			assert.strictEqual(client.last_close_code, code);
		}
	});

	test.each([1001, 1006, 2999, 5000, 0, -1, 65536, 3000.5, NaN])(
		'throws RangeError on close code %s, before any state changes',
		(code) => {
			const log = { error: vi.fn() } as any;
			const client = new FrontendWebsocketClient(TEST_URL, { log });
			client.connect();
			last_ws().fire_open();
			const ws = last_ws();

			assert.throws(() => client.disconnect(code), RangeError, /invalid close code/);

			// the socket is still open and still tracked
			assert.strictEqual(client.ws, ws as any);
			assert.strictEqual(client.status, 'connected');
			assert.strictEqual(ws.readyState, MockWebSocket.OPEN);
			assert.isNull(ws.close_code);
			assert.isNull(client.last_close_code);
			assert.strictEqual(log.error.mock.calls.length, 0);

			// a server close still reaches the client's listeners
			ws.fire_close(1006);
			assert.strictEqual(client.last_close_code, 1006);
			client.disconnect();
		}
	);

	test('cancels pending reconnect', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(1006); // abnormal close -> schedules reconnect
		assert.strictEqual(client.status, 'reconnecting');

		client.disconnect();
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);

		// no new socket opened after disconnect
		assert.strictEqual(sockets.instances.length, 1);
		assert.strictEqual(client.status, 'closed');
	});

	test('safe when no socket open', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		assert.doesNotThrow(() => client.disconnect());
		assert.strictEqual(client.status, 'closed');
	});

	test('closes a still-CONNECTING socket', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		assert.strictEqual(last_ws().readyState, MockWebSocket.CONNECTING);
		const ws = last_ws();

		client.disconnect();
		assert.strictEqual(ws.close_code, DEFAULT_CLOSE_CODE);
	});

	test('is idempotent', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		client.disconnect();
		assert.doesNotThrow(() => client.disconnect());
		assert.strictEqual(client.status, 'closed');
	});

	test('is a no-op after a server-initiated close', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		const ws = last_ws();
		ws.fire_open();
		// server-fire path nulls client.ws without calling ws.close()
		ws.fire_close(1006);
		assert.isNull(ws.close_code);

		// subsequent disconnect has no ws to act on; must stay a safe no-op
		client.disconnect();
		assert.isNull(ws.close_code);
	});

	test('logs and swallows errors thrown by underlying close()', () => {
		const log = { error: vi.fn() } as any;
		const client = new FrontendWebsocketClient(TEST_URL, { log });
		client.connect();
		last_ws().fire_open();
		last_ws().close_throws = true;

		assert.doesNotThrow(() => client.disconnect());
		assert.strictEqual(log.error.mock.calls.length, 1);
		assert.strictEqual(client.status, 'closed');
	});
});

describe('send', () => {
	test('returns false when not connected', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		assert.strictEqual(client.send({ hello: 'world' }), false);

		client.connect(); // status 'connecting', not 'connected'
		assert.strictEqual(client.send({ hello: 'world' }), false);
	});

	test('serializes and forwards payload when connected', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const result = client.send({ jsonrpc: '2.0', method: 'ping' });
		assert.strictEqual(result, true);
		assert.deepStrictEqual(last_ws().sent, [JSON.stringify({ jsonrpc: '2.0', method: 'ping' })]);
	});

	test('returns false and logs when underlying send throws', () => {
		const log = { error: vi.fn() } as any;
		const client = new FrontendWebsocketClient(TEST_URL, { log });
		client.connect();
		last_ws().fire_open();

		vi.spyOn(last_ws(), 'send').mockImplementation(() => {
			throw new Error('boom');
		});

		const result = client.send({ x: 1 });
		assert.strictEqual(result, false);
		assert.strictEqual(log.error.mock.calls.length, 1);
		assert.instanceOf(client.last_send_error, Error);
		assert.strictEqual(client.last_send_error.message, 'boom');
	});

	test('returns false after disconnect', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		client.disconnect();

		assert.strictEqual(client.send({ x: 1 }), false);
	});
});

describe('last_send_error', () => {
	test('is null initially and on successful sends', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		assert.isNull(client.last_send_error);

		client.connect();
		last_ws().fire_open();
		assert.strictEqual(client.send({ x: 1 }), true);
		assert.isNull(client.last_send_error);
	});

	test('resets to null on next successful send after a throw', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const send_spy = vi.spyOn(last_ws(), 'send').mockImplementationOnce(() => {
			throw new Error('transient');
		});
		assert.strictEqual(client.send({ x: 1 }), false);
		assert.strictEqual(client.last_send_error?.message, 'transient');

		// next call falls through to the unmocked impl, which succeeds
		assert.strictEqual(client.send({ x: 2 }), true);
		assert.isNull(client.last_send_error);
		assert.strictEqual(send_spy.mock.calls.length, 2);
	});

	test('wraps non-Error throws in an Error', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		vi.spyOn(last_ws(), 'send').mockImplementation(() => {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw 'plain string';
		});

		assert.strictEqual(client.send({ x: 1 }), false);
		assert.instanceOf(client.last_send_error, Error);
		assert.strictEqual(client.last_send_error.message, 'plain string');
	});

	test('is not touched when send short-circuits on not-connected', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		vi.spyOn(last_ws(), 'send').mockImplementation(() => {
			throw new Error('boom');
		});
		assert.strictEqual(client.send({ x: 1 }), false);
		assert.strictEqual(client.last_send_error?.message, 'boom');

		// disconnect so send() short-circuits on !connected — field must stay.
		client.disconnect();
		assert.strictEqual(client.send({ x: 2 }), false);
		assert.strictEqual(client.last_send_error?.message, 'boom');
	});
});

describe('message handlers', () => {
	test('add_message_handler receives parsed events', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();

		const received: Array<string> = [];
		client.add_message_handler((event) => received.push(event.data as string));

		last_ws().fire_message('hello');
		last_ws().fire_message('world');

		assert.deepStrictEqual(received, ['hello', 'world']);
	});

	test('unsubscribe stops delivery', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();

		const received: Array<string> = [];
		const off = client.add_message_handler((event) => received.push(event.data as string));

		last_ws().fire_message('first');
		off();
		last_ws().fire_message('second');

		assert.deepStrictEqual(received, ['first']);
	});

	test('multiple handlers all fire', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();

		const a = vi.fn();
		const b = vi.fn();
		client.add_message_handler(a);
		client.add_message_handler(b);

		last_ws().fire_message('x');
		assert.strictEqual(a.mock.calls.length, 1);
		assert.strictEqual(b.mock.calls.length, 1);
	});
});

describe('error handlers', () => {
	test('add_error_handler receives error events', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();

		const handler = vi.fn();
		client.add_error_handler(handler);

		last_ws().fire_error();
		assert.strictEqual(handler.mock.calls.length, 1);
	});

	test('unsubscribe stops delivery', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();

		const handler = vi.fn();
		const off = client.add_error_handler(handler);

		last_ws().fire_error();
		off();
		last_ws().fire_error();

		assert.strictEqual(handler.mock.calls.length, 1);
	});

	test('logs error when a logger is provided', () => {
		const log = { error: vi.fn() } as any;
		const client = new FrontendWebsocketClient(TEST_URL, { log });
		client.connect();

		last_ws().fire_error();
		assert.strictEqual(log.error.mock.calls.length, 1);
	});

	test('error alone does not change status or schedule reconnect', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		last_ws().fire_error();
		// per source comment: browsers fire `close` after error; reconnect lives there
		assert.strictEqual(client.status, 'connected');
		assert.strictEqual(client.reconnect_count, 0);
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 1);
	});
});

describe('handler fault isolation', () => {
	test('message handler throw does not block subsequent handlers', () => {
		const log = { error: vi.fn() } as any;
		const client = new FrontendWebsocketClient(TEST_URL, { log });
		client.connect();

		const second = vi.fn();
		client.add_message_handler(() => {
			throw new Error('first throws');
		});
		client.add_message_handler(second);

		last_ws().fire_message('x');
		assert.strictEqual(second.mock.calls.length, 1);
		assert.strictEqual(log.error.mock.calls.length, 1);
	});

	test('error handler throw does not block subsequent handlers', () => {
		const log = { error: vi.fn() } as any;
		const client = new FrontendWebsocketClient(TEST_URL, { log });
		client.connect();

		const second = vi.fn();
		client.add_error_handler(() => {
			throw new Error('first throws');
		});
		client.add_error_handler(second);

		last_ws().fire_error();
		assert.strictEqual(second.mock.calls.length, 1);
		// 1 for the websocket error itself + 1 for the thrown handler
		assert.strictEqual(log.error.mock.calls.length, 2);
	});
});

describe('socket_status_to_async_status', () => {
	test('maps connection states onto the 4-way AsyncStatus', () => {
		assert.strictEqual(socket_status_to_async_status('initial', false), 'initial');
		assert.strictEqual(socket_status_to_async_status('connecting', false), 'pending');
		assert.strictEqual(socket_status_to_async_status('connected', false), 'success');
		assert.strictEqual(socket_status_to_async_status('reconnecting', false), 'failure');
	});

	test('splits closed by revoked — clean close reads as initial, revoked as failure', () => {
		assert.strictEqual(socket_status_to_async_status('closed', false), 'initial');
		assert.strictEqual(socket_status_to_async_status('closed', true), 'failure');
	});

	test('revoked only affects the closed branch — pending/success ignore it', () => {
		// Real clients shouldn't ever land here (revoked implies closed) but
		// the adapter is pure; assert it doesn't lie about the active states.
		assert.strictEqual(socket_status_to_async_status('connecting', true), 'pending');
		assert.strictEqual(socket_status_to_async_status('connected', true), 'success');
	});
});

describe('full lifecycle', () => {
	test('connect → close → reconnect → open → disconnect', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		const messages: Array<string> = [];
		client.add_message_handler((e) => messages.push(e.data as string));

		// initial connection
		client.connect();
		last_ws().fire_open();
		assert.strictEqual(client.status, 'connected');
		assert.strictEqual(client.send({ hi: 1 }), true);

		// message survives across the handler map
		last_ws().fire_message('one');

		// unexpected close triggers reconnect
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(sockets.instances.length, 2);

		// new socket opens; counter resets; message handler still wired
		last_ws().fire_open();
		last_ws().fire_message('two');
		assert.strictEqual(client.reconnect_count, 0);

		client.disconnect();
		assert.strictEqual(client.status, 'closed');
		assert.deepStrictEqual(messages, ['one', 'two']);
	});
});

describe('will_reconnect and ws.queue routing', () => {
	const echo_spec = {
		method: 'echo',
		kind: 'request_response',
		initiator: 'frontend',
		auth: { account: 'none', actor: 'none' },
		side_effects: true,
		input: object({ message: string }),
		output: object({ message: string }),
		async: true,
		description: 'Echo back the input'
	} satisfies ActionSpecUnion;

	/** A connected client behind `create_frontend_rpc_client` with `ws.queue`, HTTP answering every call. */
	const setup = (options?: ConstructorParameters<typeof FrontendWebsocketClient>[1]) => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, options);
		client.connect();
		last_ws().fire_open();
		const fetch_spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			const { id } = JSON.parse(init!.body as string);
			return new Response(
				JSON.stringify({ jsonrpc: '2.0', id, result: { message: 'over http' } }),
				{
					status: 200,
					headers: { 'content-type': 'application/json' }
				}
			);
		});
		const { api_result } = create_frontend_rpc_client<{
			echo: (input: { message: string }) => Promise<{ ok: boolean; value?: unknown }>;
		}>({ specs: [echo_spec], ws: { client, queue: true } });
		return { client, fetch_spy, api_result };
	};

	test('will_reconnect holds only while the socket is opening on its own', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		assert.isFalse(client.will_reconnect, 'initial');
		client.connect();
		assert.isTrue(client.will_reconnect, 'connecting');
		last_ws().fire_open();
		assert.isFalse(client.will_reconnect, 'connected');
		last_ws().fire_close(1006);
		assert.isTrue(client.will_reconnect, 'reconnecting');
		client.cancel_reconnect();
		assert.isFalse(client.will_reconnect, 'reconnect cancelled');
	});

	test('during a reconnect a queued request waits for the socket', async () => {
		const { client, fetch_spy, api_result } = setup();
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');
		const pending = api_result.echo({ message: 'x' });
		await vi.advanceTimersByTimeAsync(DEFAULT_RECONNECT_DELAY);
		last_ws().fire_open();
		const frame = JSON.parse(last_ws().sent.at(-1)!);
		assert.strictEqual(frame.method, 'echo');
		last_ws().fire_message(
			JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { message: 'over ws' } })
		);
		const result = await pending;
		assert.deepStrictEqual(result.value, { message: 'over ws' });
		assert.strictEqual(fetch_spy.mock.calls.length, 0, 'never went over HTTP');
	});

	const no_reconnect_cases: Array<[string, (client: FrontendWebsocketClient) => void, object?]> = [
		['a superseded close', () => last_ws().fire_close(WS_CLOSE_CONNECTION_LIMIT)],
		['a permission-revoked close', () => last_ws().fire_close(WS_CLOSE_PERMISSION_REVOKED)],
		['disconnect()', (client) => client.disconnect()],
		['a close with reconnect disabled', () => last_ws().fire_close(1006), { reconnect: false }]
	];
	for (const [label, close, options] of no_reconnect_cases) {
		test(`after ${label} a queued request goes over HTTP`, async () => {
			const { client, fetch_spy, api_result } = setup(options);
			close(client);
			assert.strictEqual(client.status, 'closed');
			assert.isFalse(client.will_reconnect);
			const result = await api_result.echo({ message: 'x' });
			assert.deepStrictEqual(result.value, { message: 'over http' });
			assert.strictEqual(fetch_spy.mock.calls.length, 1);
		});
	}
});
