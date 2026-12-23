// @vitest-environment jsdom

/**
 * Tests for `FrontendWebsocketClient.request()` — responses, cancellation, the
 * durable queue, and the error codes a caller can branch on.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';

vi.mock('esm-env', () => ({ BROWSER: true, DEV: true, NODE: true }));

import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	FrontendWebsocketClient,
	DEFAULT_RECONNECT_DELAY,
	DEFAULT_QUEUE_MAX_SIZE
} from '#lib/actions/socket.svelte.ts';
import {
	WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT,
	WS_CLOSE_SESSION_REVOKED
} from '#lib/actions/transports.ts';
import { cancel_action_spec } from '#lib/actions/cancel.ts';
import { FrontendWebsocketTransport } from '#lib/actions/transports_ws.ts';
import { create_jsonrpc_request } from '#lib/http/jsonrpc_helpers.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import {
	install_mock_websocket,
	MockWebSocket,
	type MockWebSocketInstall
} from '#lib/testing/mock_websocket.ts';

import { TEST_URL, make_response, make_error_response } from './socket_test_helpers.ts';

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

describe('request()', () => {
	test('sends a JSON-RPC request frame and resolves on matching response', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const promise = client.request<{ value: string }>('echo', { value: 'hi' });

		assert.strictEqual(last_ws().sent.length, 1);
		const frame = JSON.parse(last_ws().sent[0]!);
		assert.strictEqual(frame.jsonrpc, '2.0');
		assert.strictEqual(frame.id, 1);
		assert.strictEqual(frame.method, 'echo');
		assert.deepStrictEqual(frame.params, { value: 'hi' });

		last_ws().fire_message(make_response(1, { value: 'echoed' }));
		assert.deepStrictEqual(await promise, { value: 'echoed' });
	});

	test('omits params from the frame when not given', async () => {
		// the absent form is the one shape every server admits for a `void`
		// input, including servers that refuse `{}` with `invalid_params`
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const omitted = client.request('ping');
		const explicit_undefined = client.request('ping', undefined);
		for (const sent of last_ws().sent) {
			assert.notProperty(JSON.parse(sent), 'params', `params must be omitted: ${sent}`);
		}

		last_ws().fire_message(make_response(1, null));
		last_ws().fire_message(make_response(2, null));
		await omitted;
		await explicit_undefined;
	});

	test('a parameterless request through FrontendWebsocketTransport reaches the wire without params', async () => {
		// the path a `void`-input action takes from the frontend RPC client: the
		// request message has no `params` key, the transport hands the
		// connection `message.params` (`undefined`), and the frame must keep it
		// absent rather than defaulting it
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		const transport = new FrontendWebsocketTransport(client, async () => null);

		const response = transport.send(create_jsonrpc_request('session_load', undefined, 'req_1'));
		assert.strictEqual(last_ws().sent.length, 1);
		const frame = JSON.parse(last_ws().sent[0]!);
		assert.strictEqual(frame.method, 'session_load');
		assert.strictEqual(frame.id, 'req_1');
		assert.notProperty(frame, 'params');

		last_ws().fire_message(JSON.stringify({ jsonrpc: '2.0', id: 'req_1', result: { ok: true } }));
		assert.deepStrictEqual(await response, {
			jsonrpc: '2.0',
			id: 'req_1',
			result: { ok: true }
		});
	});

	test('sends an explicit empty params object as given', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		assert.deepStrictEqual(JSON.parse(last_ws().sent[0]!).params, {});

		last_ws().fire_message(make_response(1, null));
		await promise;
	});

	test('rejects on matching error frame with wire code preserved verbatim', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', { value: 'x' });
		last_ws().fire_message(make_error_response(1, -32602, 'invalid params', { field: 'x' }));

		const err = await assert_rejects(() => promise, /invalid params/);
		// The transport's catch block re-emits the code verbatim, so the wire
		// code must land on the ThrownJsonrpcError rather than being stringified
		// into the message.
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, -32602);
		assert.strictEqual(err.message, 'invalid params');
		assert.deepStrictEqual(err.data, { field: 'x' });
	});

	test('malformed error frame (no code) falls back to internal_error', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		// Intentionally malformed: non-numeric code, empty message.
		last_ws().fire_message(
			JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 'not-a-number', message: '' } })
		);

		const err = await assert_rejects(() => promise, /unknown error/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.internal_error);
	});

	test('an error frame whose code is outside the JSON-RPC set falls back to internal_error', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		last_ws().fire_message(make_error_response(1, 42, 'odd code', { field: 'x' }));

		const err = await assert_rejects(() => promise, /odd code/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.internal_error);
		assert.strictEqual(err.message, 'odd code');
		assert.deepStrictEqual(err.data, { field: 'x' });
	});

	test('monotonic ids across concurrent requests', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		void client.request('a');
		void client.request('b');
		void client.request('c');

		const ids = last_ws().sent.map((s) => JSON.parse(s).id);
		assert.deepStrictEqual(ids, [1, 2, 3]);
	});

	test('intercepted responses do NOT fan out to message handlers', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const handler = vi.fn();
		client.add_message_handler(handler);

		void client.request('echo', {});
		last_ws().fire_message(make_response(1, { ok: true }));

		assert.strictEqual(handler.mock.calls.length, 0);
	});

	test('notifications (no id) still fan out to message handlers', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const handler = vi.fn();
		client.add_message_handler(handler);

		last_ws().fire_message(
			JSON.stringify({ jsonrpc: '2.0', method: 'progress', params: { n: 1 } })
		);
		assert.strictEqual(handler.mock.calls.length, 1);
	});

	test('response frames for unknown ids fall through to message handlers', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const handler = vi.fn();
		client.add_message_handler(handler);

		// no pending request; response frame is not ours
		last_ws().fire_message(make_response(999, { stray: true }));
		assert.strictEqual(handler.mock.calls.length, 1);
	});

	test('pre-aborted signal rejects immediately without sending', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const controller = new AbortController();
		controller.abort();
		const promise = client.request('echo', {}, { signal: controller.signal });

		await assert_rejects(() => promise, /aborted/);
		assert.strictEqual(last_ws().sent.length, 0);
	});

	test('post-send abort rejects and removes from pending', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const controller = new AbortController();
		const promise = client.request('echo', {}, { signal: controller.signal });
		assert.strictEqual(last_ws().sent.length, 1);

		controller.abort();
		await assert_rejects(() => promise, /aborted/);

		// late response arrives — no crash; no duplicate dispatch
		const handler = vi.fn();
		client.add_message_handler(handler);
		last_ws().fire_message(make_response(1, 'late'));
		// the aborted request was removed from pending, so this falls through to handlers
		assert.strictEqual(handler.mock.calls.length, 1);
	});

	test('rejects pending on socket close (abnormal)', async () => {
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: false });
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		last_ws().fire_close(1006);

		await assert_rejects(() => promise, /connection closed/);
	});

	test('rejects pending on session revocation with revoked-reason', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);

		await assert_rejects(() => promise, /session revoked/);
	});

	test('rejects immediately when called after revocation', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, true);

		await assert_rejects(() => client.request('echo'), /session revoked/);
	});

	test('queue: false rejects immediately when disconnected', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		// never connected
		await assert_rejects(() => client.request('echo', {}, { queue: false }), /not connected/);
	});

	test('rejects pending when user-initiated disconnect', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		client.disconnect();

		// teardown rejects pending with "socket torn down"
		await assert_rejects(() => promise, /socket torn down/);
	});

	test('rejects pending when a disconnect drops a socket already closing', async () => {
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: false });
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		// closing on its own (the heartbeat timeout's close, say), its close
		// event not yet delivered
		last_ws().close(WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT);
		assert.strictEqual(last_ws().readyState, MockWebSocket.CLOSING);
		client.disconnect();

		await assert_rejects(() => promise, /socket torn down/);
		// this teardown sent no close, so it records none
		assert.isNull(client.last_close_code);
	});

	test('rejects pending when a reconnect drops a socket already closing', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		const first = last_ws();

		const promise = client.request('echo', {});
		first.close(WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT);
		client.connect();

		await assert_rejects(() => promise, /socket torn down/);
		assert.notStrictEqual(last_ws(), first);
	});

	test('resolves concurrent requests correctly when responses arrive out of order', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const p1 = client.request<string>('a');
		const p2 = client.request<string>('b');
		const p3 = client.request<string>('c');

		// respond in reverse order
		last_ws().fire_message(make_response(3, 'C'));
		last_ws().fire_message(make_response(1, 'A'));
		last_ws().fire_message(make_response(2, 'B'));

		assert.deepStrictEqual(await Promise.all([p1, p2, p3]), ['A', 'B', 'C']);
	});

	test('send failure mid-flight with queue on — requeues for later flush', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		// Force a one-shot send failure on the connected socket.
		const send_spy = vi.spyOn(last_ws(), 'send').mockImplementationOnce(() => {
			throw new Error('transient');
		});

		const p = client.request<string>('echo', { value: 'x' });

		// first attempt failed; no frame landed on the wire yet
		assert.strictEqual(send_spy.mock.calls.length, 1);
		assert.strictEqual(last_ws().sent.length, 0);

		// Trigger a flush by simulating an open event on the same socket —
		// queued request re-sends via the (now unmocked) real send path.
		last_ws().fire_open();
		assert.strictEqual(last_ws().sent.length, 1);
		const sent = JSON.parse(last_ws().sent[0]!);
		assert.strictEqual(sent.method, 'echo');

		last_ws().fire_message(make_response(sent.id, 'ok'));
		assert.strictEqual(await p, 'ok');
	});

	test('params that do not serialize reject at once with queue on, never requeued', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		// every flush would fail the same way
		let error: unknown;
		client.request('echo', { value: 1n }).catch((e: unknown) => {
			error = e;
		});
		await Promise.resolve();
		await Promise.resolve();

		assert.instanceOf(error, ThrownJsonrpcError);
		assert.strictEqual(error.code, JSONRPC_ERROR_CODES.internal_error);
		const { last_send_error } = client;
		assert.instanceOf(last_send_error, TypeError);

		// a flush would fail to send it again, with an error of its own
		last_ws().fire_open();
		assert.strictEqual(client.last_send_error, last_send_error);
	});

	test('send failure mid-flight with queue: false — rejects immediately', async () => {
		const client = new FrontendWebsocketClient(TEST_URL, { queue: false });
		client.connect();
		last_ws().fire_open();

		vi.spyOn(last_ws(), 'send').mockImplementationOnce(() => {
			throw new Error('transient');
		});

		await assert_rejects(() => client.request('echo', {}, { queue: false }), /send failed/);
	});
});

// --- request() signal → cancel notification ---

describe('request() signal → cancel notification', () => {
	test('aborting a sent request emits a cancel notification for that id', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const controller = new AbortController();
		const promise = client.request('echo', { value: 'x' }, { signal: controller.signal });
		assert.strictEqual(last_ws().sent.length, 1);
		const req_frame = JSON.parse(last_ws().sent[0]!);
		assert.strictEqual(req_frame.method, 'echo');

		controller.abort();
		await assert_rejects(() => promise, /aborted/);

		// Request frame + cancel notification.
		assert.strictEqual(last_ws().sent.length, 2);
		const cancel_frame = JSON.parse(last_ws().sent[1]!);
		assert.strictEqual(cancel_frame.jsonrpc, '2.0');
		assert.strictEqual(cancel_frame.method, cancel_action_spec.method);
		assert.deepStrictEqual(cancel_frame.params, { request_id: req_frame.id });
		assert.strictEqual('id' in cancel_frame, false);
	});

	test('pre-aborted signal does not send a cancel (nothing was sent)', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const controller = new AbortController();
		controller.abort();
		await assert_rejects(
			() => client.request('echo', {}, { signal: controller.signal }),
			/aborted/
		);

		// No frames — not the request, not a cancel.
		assert.strictEqual(last_ws().sent.length, 0);
	});

	test('aborting a queued-but-never-sent request does not emit a cancel', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		// Never connected → the request sits in the durable queue.
		const controller = new AbortController();
		const promise = client.request('echo', {}, { signal: controller.signal });

		controller.abort();
		await assert_rejects(() => promise, /aborted/);

		// Connect — nothing to flush, and critically no stray cancel frame.
		client.connect();
		last_ws().fire_open();
		assert.strictEqual(last_ws().sent.length, 0);
	});

	test('cancel is suppressed if the response arrived first (race)', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const controller = new AbortController();
		const promise = client.request('echo', { value: 'x' }, { signal: controller.signal });
		const req_frame = JSON.parse(last_ws().sent[0]!);

		// Response arrives first — pending map cleared, signal listener detached.
		last_ws().fire_message(make_response(req_frame.id, { value: 'echoed' }));
		assert.deepStrictEqual(await promise, { value: 'echoed' });

		// Late abort must not fire a cancel frame for a settled request.
		controller.abort();
		assert.strictEqual(last_ws().sent.length, 1);
	});

	test('cancel is dropped when socket is disconnected (server cleans up on close)', async () => {
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: false });
		client.connect();
		last_ws().fire_open();

		const controller = new AbortController();
		const promise = client.request('echo', {}, { signal: controller.signal });
		assert.strictEqual(last_ws().sent.length, 1);

		// Close the socket. `#handle_close` rejects the pending request with a
		// connection-closed error — the abort closure no longer has a pending
		// entry to delete, so no cancel frame fires.
		last_ws().fire_close(1006);
		await assert_rejects(() => promise, /connection closed/);

		controller.abort();
		// Still just the one request frame on the wire — no late cancel.
		assert.strictEqual(last_ws().sent.length, 1);
	});

	test('aborting one of many in-flight requests cancels only its id', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const c1 = new AbortController();
		const p1 = client.request('a', {}, { signal: c1.signal });
		void client.request('b', {});
		void client.request('c', {});

		assert.strictEqual(last_ws().sent.length, 3);
		const id_a = JSON.parse(last_ws().sent[0]!).id;

		c1.abort();
		await assert_rejects(() => p1, /aborted/);

		assert.strictEqual(last_ws().sent.length, 4);
		const cancel_frame = JSON.parse(last_ws().sent[3]!);
		assert.strictEqual(cancel_frame.method, cancel_action_spec.method);
		assert.deepStrictEqual(cancel_frame.params, { request_id: id_a });
	});
});

// --- durable queue ---

describe('durable queue', () => {
	test('queues while disconnected and flushes in order on reopen', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		const p1 = client.request<string>('a', {});
		const p2 = client.request<string>('b', {});

		// nothing sent yet — no socket constructed
		assert.strictEqual(sockets.instances.length, 0);

		client.connect();
		last_ws().fire_open();

		// flush happened in open handler, in FIFO order
		assert.strictEqual(last_ws().sent.length, 2);
		const ids = last_ws().sent.map((s) => JSON.parse(s));
		assert.strictEqual(ids[0].method, 'a');
		assert.strictEqual(ids[1].method, 'b');

		last_ws().fire_message(make_response(ids[0].id, 'A'));
		last_ws().fire_message(make_response(ids[1].id, 'B'));
		assert.strictEqual(await p1, 'A');
		assert.strictEqual(await p2, 'B');
	});

	test('a queued request without params flushes without params', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		const promise = client.request('ping');

		client.connect();
		last_ws().fire_open();

		assert.strictEqual(last_ws().sent.length, 1);
		const frame = JSON.parse(last_ws().sent[0]!);
		assert.strictEqual(frame.method, 'ping');
		assert.notProperty(frame, 'params');

		last_ws().fire_message(make_response(frame.id, null));
		await promise;
	});

	test('overflow rejects the new call with a queue_overflow-shaped error', async () => {
		const client = new FrontendWebsocketClient(TEST_URL, { queue: { max_size: 2 } });
		const p1 = client.request('a', {});
		const p2 = client.request('b', {});
		const p3 = client.request('c', {});

		await assert_rejects(() => p3, /queue overflow.*max=2/);

		// the first two are still pending (not rejected)
		let p1_done = false;
		let p2_done = false;
		void p1.finally(() => (p1_done = true));
		void p2.finally(() => (p2_done = true));
		await Promise.resolve();
		assert.strictEqual(p1_done, false);
		assert.strictEqual(p2_done, false);
	});

	test('DEFAULT_QUEUE_MAX_SIZE bound used by default', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		// fill the queue to the default bound; the next call rejects.
		const in_flight: Array<Promise<unknown>> = [];
		for (let i = 0; i < DEFAULT_QUEUE_MAX_SIZE; i++) {
			in_flight.push(client.request(`m${i}`, {}).catch(() => undefined));
		}
		await assert_rejects(() => client.request('overflow', {}), /queue overflow/);
		// cleanup — reject the rest by disconnect so vitest doesn't flag unhandled rejections
		client.disconnect();
		await Promise.all(in_flight);
	});

	test('queue: false disables queuing — rejects rather than buffers', async () => {
		const client = new FrontendWebsocketClient(TEST_URL, { queue: false });
		await assert_rejects(() => client.request('a', {}), /not connected/);

		client.connect();
		last_ws().fire_open();
		// no stray buffered frames fire on open
		assert.strictEqual(last_ws().sent.length, 0);
	});

	test('aborted queued requests skip send on flush', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		const controller = new AbortController();
		const aborted_p = client.request('a', {}, { signal: controller.signal });
		const kept_p = client.request<string>('b', {});

		controller.abort();
		await assert_rejects(() => aborted_p, /aborted/);

		client.connect();
		last_ws().fire_open();

		// only `b` survived the flush
		assert.strictEqual(last_ws().sent.length, 1);
		const sent = JSON.parse(last_ws().sent[0]!);
		assert.strictEqual(sent.method, 'b');

		last_ws().fire_message(make_response(sent.id, 'B'));
		assert.strictEqual(await kept_p, 'B');
	});

	test('session revocation drains the queue', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		const p = client.request('a', {});
		client.connect();
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);

		await assert_rejects(() => p, /session revoked/);
		assert.strictEqual(client.revoked, true);
	});

	test('disconnect drains the queue with client-disconnected reason', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		const p = client.request('a', {});
		client.disconnect();

		await assert_rejects(() => p, /client disconnected/);
	});

	test('raw send() is never queued — drops on disconnect', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		// not connected
		assert.strictEqual(client.send({ hi: 'queue-me-please' }), false);

		client.connect();
		last_ws().fire_open();
		// no buffered frame was replayed
		assert.strictEqual(last_ws().sent.length, 0);
	});

	test('queued send failure during flush rejects with internal_error', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		// Not connected → request lands in the durable queue.
		const p = client.request('echo', {});

		client.connect();
		// Fail the flush-time send on the freshly-opened socket.
		vi.spyOn(last_ws(), 'send').mockImplementationOnce(() => {
			throw new Error('flush boom');
		});
		last_ws().fire_open();

		const err = await assert_rejects(() => p, /queued request send failed/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.internal_error);
	});

	test('queue survives abnormal close and flushes on reconnected socket', async () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		// Abnormal close drops pending + schedules reconnect. Queue stays empty.
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');

		// User issues a request mid-reconnect — queued because not connected.
		const p = client.request<string>('delayed', {});
		assert.strictEqual(sockets.instances.length, 1);

		// Reconnect fires; second socket opens and the queued request lands.
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(sockets.instances.length, 2);
		last_ws().fire_open();
		assert.strictEqual(last_ws().sent.length, 1);
		const frame = JSON.parse(last_ws().sent[0]!);
		assert.strictEqual(frame.method, 'delayed');

		last_ws().fire_message(make_response(frame.id, 'ok'));
		assert.strictEqual(await p, 'ok');
	});
});

// --- error-code contract ---
//
// Every rejection produced by `FrontendWebsocketClient.request()` must be a
// `ThrownJsonrpcError` with a code that callers can branch on. The transport
// relies on this to preserve the code verbatim when wrapping into a
// `JsonrpcErrorResponse` envelope.

describe('request() ThrownJsonrpcError codes', () => {
	test('session revoked at entry → unauthenticated', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);

		const err = await assert_rejects(() => client.request('echo'), /session revoked/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.unauthenticated);
	});

	test('pre-aborted signal → request_cancelled', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const controller = new AbortController();
		controller.abort();
		const err = await assert_rejects(
			() => client.request('echo', {}, { signal: controller.signal }),
			/aborted/
		);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.request_cancelled);
	});

	test('mid-flight abort → request_cancelled', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const controller = new AbortController();
		const promise = client.request('echo', {}, { signal: controller.signal });
		controller.abort();

		const err = await assert_rejects(() => promise, /aborted/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.request_cancelled);
	});

	test('queue=false + disconnected → service_unavailable', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);

		const err = await assert_rejects(
			() => client.request('echo', {}, { queue: false }),
			/not connected/
		);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.service_unavailable);
	});

	test('queue overflow → queue_overflow', async () => {
		const client = new FrontendWebsocketClient(TEST_URL, { queue: { max_size: 1 } });
		const kept = client.request('a', {}).catch(() => undefined);

		const err = await assert_rejects(() => client.request('b', {}), /queue overflow/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.queue_overflow);

		client.disconnect();
		await kept;
	});

	test('close while pending → service_unavailable', async () => {
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: false });
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		last_ws().fire_close(1006);

		const err = await assert_rejects(() => promise, /connection closed/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.service_unavailable);
	});

	test('session revoked close → unauthenticated', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);

		const err = await assert_rejects(() => promise, /session revoked/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.unauthenticated);
	});

	test('user-initiated disconnect → service_unavailable', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		client.disconnect();

		const err = await assert_rejects(() => promise, /socket torn down/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.service_unavailable);
	});

	test('inline send throws with queue=false → internal_error', async () => {
		const client = new FrontendWebsocketClient(TEST_URL, { queue: false });
		client.connect();
		last_ws().fire_open();

		vi.spyOn(last_ws(), 'send').mockImplementationOnce(() => {
			throw new Error('transient');
		});

		const err = await assert_rejects(
			() => client.request('echo', {}, { queue: false }),
			/send failed/
		);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.internal_error);
	});

	test('wire error frame → code preserved verbatim with data', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		const promise = client.request('echo', {});
		last_ws().fire_message(
			make_error_response(1, JSONRPC_ERROR_CODES.forbidden, 'nope', { why: 'x' })
		);

		const err = await assert_rejects(() => promise, /nope/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.forbidden);
		assert.strictEqual(err.message, 'nope');
		assert.deepStrictEqual(err.data, { why: 'x' });
	});
});
