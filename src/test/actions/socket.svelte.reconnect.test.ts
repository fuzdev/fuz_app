// @vitest-environment jsdom

/**
 * Tests for `FrontendWebsocketClient`'s reconnects and closes — the backoff,
 * the closes that stop it, and the late events of a socket already torn down.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';

vi.mock('esm-env', () => ({ BROWSER: true, DEV: true, NODE: true }));

import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	FrontendWebsocketClient,
	DEFAULT_CLOSE_CODE,
	DEFAULT_RECONNECT_DELAY,
	DEFAULT_RECONNECT_DELAY_MAX,
	socket_status_to_async_status
} from '#lib/actions/socket.svelte.ts';
import {
	WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT,
	WS_CLOSE_CONNECTION_LIMIT,
	WS_CLOSE_CONNECTION_LIMIT_REASON,
	WS_CLOSE_GOING_AWAY,
	WS_CLOSE_GOING_AWAY_REASON,
	WS_CLOSE_OUTBOUND_OVERFLOW,
	WS_CLOSE_OUTBOUND_OVERFLOW_REASON,
	WS_CLOSE_PERMISSION_REVOKED,
	WS_CLOSE_PERMISSION_REVOKED_REASON,
	WS_CLOSE_SESSION_REVOKED
} from '#lib/actions/transports.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import {
	install_mock_websocket,
	MockWebSocket,
	type MockWebSocketInstall
} from '#lib/testing/mock_websocket.ts';

import { TEST_URL, make_response } from './socket_test_helpers.ts';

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

describe('auto-reconnect', () => {
	test('abnormal close schedules reconnect with base delay', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(1006);

		assert.strictEqual(client.status, 'reconnecting');
		assert.strictEqual(client.reconnect_count, 1);
		assert.strictEqual(client.current_reconnect_delay, DEFAULT_RECONNECT_DELAY);

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(sockets.instances.length, 2);
		assert.strictEqual(client.status, 'connecting');
	});

	test('a server shutdown close (WS_CLOSE_GOING_AWAY) reconnects and is not terminal', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(WS_CLOSE_GOING_AWAY, WS_CLOSE_GOING_AWAY_REASON);

		assert.strictEqual(client.status, 'reconnecting');
		assert.strictEqual(client.reconnect_count, 1);
		assert.strictEqual(client.current_reconnect_delay, DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(client.revoked, false);
		assert.strictEqual(client.superseded, false);
		assert.strictEqual(client.last_close_code, WS_CLOSE_GOING_AWAY);

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(sockets.instances.length, 2);
		assert.strictEqual(client.status, 'connecting');
	});

	test('an outbound overflow close (WS_CLOSE_OUTBOUND_OVERFLOW) reconnects and is not terminal', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(WS_CLOSE_OUTBOUND_OVERFLOW, WS_CLOSE_OUTBOUND_OVERFLOW_REASON);

		// an ordinary reconnectable close: the credential is good and nothing
		// took the connection's place
		assert.strictEqual(client.status, 'reconnecting');
		assert.strictEqual(client.reconnect_count, 1);
		assert.strictEqual(client.current_reconnect_delay, DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(client.revoked, false);
		assert.strictEqual(client.superseded, false);
		assert.strictEqual(client.last_close_code, WS_CLOSE_OUTBOUND_OVERFLOW);

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(sockets.instances.length, 2);
		assert.strictEqual(client.status, 'connecting');
	});

	test('exponential backoff increments delay', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.current_reconnect_delay, DEFAULT_RECONNECT_DELAY);

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		last_ws().fire_close(1006);
		// delay = 1000 * 1.5^1 = 1500
		assert.strictEqual(client.current_reconnect_delay, 1500);

		vi.advanceTimersByTime(1500);
		last_ws().fire_close(1006);
		// delay = round(1000 * 1.5^2) = 2250
		assert.strictEqual(client.current_reconnect_delay, 2250);
	});

	test('caps at reconnect delay_max', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, {
			reconnect: { delay: 1000, delay_max: 3000, factor: 10 }
		});
		client.connect();

		last_ws().fire_close(1006);
		assert.strictEqual(client.current_reconnect_delay, 1000);
		vi.advanceTimersByTime(1000);

		last_ws().fire_close(1006);
		// 1000 * 10^1 = 10000, capped at 3000
		assert.strictEqual(client.current_reconnect_delay, 3000);
	});

	test('successful reconnect resets the counter', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.reconnect_count, 1);

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		last_ws().fire_open();

		assert.strictEqual(client.reconnect_count, 0);
		assert.strictEqual(client.current_reconnect_delay, 0);
		assert.strictEqual(client.status, 'connected');
	});

	test('reconnect:false skips reconnect scheduling', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: false });
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(1006);

		assert.strictEqual(client.status, 'closed');
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 1);
	});

	test('reconnect config overrides individual fields', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: { delay: 500 } });
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.current_reconnect_delay, 500);
	});
});

describe('session revocation', () => {
	test('WS_CLOSE_SESSION_REVOKED schedules no reconnect', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.status, 'closed');
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 1);
	});

	test('an explicit connect() reopens and clears revoked', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, true);

		client.connect();
		assert.strictEqual(sockets.instances.length, 2);
		assert.strictEqual(client.revoked, false);
		assert.strictEqual(client.status, 'connecting');
		last_ws().fire_open();
		assert.strictEqual(client.status, 'connected');

		// the reconnect policy is intact — an ordinary close retries again
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(sockets.instances.length, 3);

		// and so is the revocation's own rule
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, true);
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 3);
	});

	test('a connect() after a revocation sends nothing asked for before it', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		const in_flight = client.request('in_flight', {});
		last_ws().fire_close(1006);
		const queued = client.request('queued', {});
		client.connect();
		// closes before it opens, so the queue was never flushed
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);
		const while_revoked = client.request('while_revoked', {});

		client.connect();
		last_ws().fire_open();
		assert.strictEqual(client.status, 'connected');
		assert.deepEqual(last_ws().sent, []);

		await assert_rejects(() => in_flight, /connection closed/);
		for (const promise of [queued, while_revoked]) {
			const error = await assert_rejects(() => promise, /session revoked/);
			assert.instanceOf(error, ThrownJsonrpcError);
			assert.strictEqual(error.code, JSONRPC_ERROR_CODES.unauthenticated);
		}

		const after = client.request<string>('after', {});
		assert.strictEqual(last_ws().sent.length, 1);
		const frame = JSON.parse(last_ws().sent[0]!);
		assert.strictEqual(frame.method, 'after');
		last_ws().fire_message(make_response(frame.id, 'ok'));
		assert.strictEqual(await after, 'ok');
	});

	test('disconnect() leaves revoked set — only connect() clears it', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);

		client.disconnect();
		assert.strictEqual(client.revoked, true);
		await assert_rejects(() => client.request('echo', {}), /session revoked/);

		client.connect();
		assert.strictEqual(client.revoked, false);
	});

	test('revocation during reconnect loop cancels it', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');

		// advance past the backoff so the scheduled reconnect fires a new socket,
		// then the server rejects it with the session-revoked close code
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.status, 'closed');

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 2);
	});
});

describe('connected derived property', () => {
	test('reflects status === connected', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		assert.strictEqual(client.connected, false);

		client.connect();
		assert.strictEqual(client.connected, false);

		last_ws().fire_open();
		assert.strictEqual(client.connected, true);

		client.disconnect();
		assert.strictEqual(client.connected, false);
	});
});

describe('revoked getter', () => {
	test('false initially, true after revocation close', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		assert.strictEqual(client.revoked, false);

		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, true);
	});

	test('distinguishes user-initiated disconnect from revocation', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		client.disconnect();

		assert.strictEqual(client.status, 'closed');
		assert.strictEqual(client.revoked, false);
	});
});

describe('permission revoked', () => {
	test('WS_CLOSE_PERMISSION_REVOKED closes without reconnecting, revoking, or superseding', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		last_ws().fire_close(WS_CLOSE_PERMISSION_REVOKED, WS_CLOSE_PERMISSION_REVOKED_REASON);
		assert.strictEqual(client.status, 'closed');
		// the credential is still good — the session is not lost
		assert.strictEqual(client.revoked, false);
		assert.strictEqual(client.superseded, false);
		assert.strictEqual(client.ws, null);
		assert.strictEqual(client.last_close_code, WS_CLOSE_PERMISSION_REVOKED);
		assert.strictEqual(client.last_close_reason, WS_CLOSE_PERMISSION_REVOKED_REASON);
		assert.strictEqual(socket_status_to_async_status(client.status, client.revoked), 'initial');

		// no reconnect on its own: the role gate may refuse it
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 1);
		assert.strictEqual(client.status, 'closed');

		// an explicit connect() reopens
		client.connect();
		assert.strictEqual(sockets.instances.length, 2);
		assert.strictEqual(client.status, 'connecting');
	});

	test('a permission-revoked close during a reconnect loop cancels it', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(1006);
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(client.reconnect_count, 1);

		last_ws().fire_close(WS_CLOSE_PERMISSION_REVOKED);
		assert.strictEqual(client.status, 'closed');
		assert.strictEqual(client.reconnect_count, 0);
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 2);
	});

	test('rejects in-flight and queued requests with forbidden', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		const queued = client.request('queued', {});
		client.connect();
		last_ws().fire_close(WS_CLOSE_PERMISSION_REVOKED);

		const queued_err = await assert_rejects(() => queued, /permission revoked/);
		assert.instanceOf(queued_err, ThrownJsonrpcError);
		assert.strictEqual(queued_err.code, JSONRPC_ERROR_CODES.forbidden);

		client.connect();
		last_ws().fire_open();
		const in_flight = client.request('in_flight', {});
		last_ws().fire_close(WS_CLOSE_PERMISSION_REVOKED);

		const in_flight_err = await assert_rejects(() => in_flight, /permission revoked/);
		assert.instanceOf(in_flight_err, ThrownJsonrpcError);
		assert.strictEqual(in_flight_err.code, JSONRPC_ERROR_CODES.forbidden);
		assert.strictEqual(client.revoked, false, 'requests after it are not refused as revoked');
	});
});

describe('connection limit', () => {
	test('WS_CLOSE_CONNECTION_LIMIT closes without reconnecting or revoking', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		assert.strictEqual(client.superseded, false);
		client.connect();
		last_ws().fire_open();

		last_ws().fire_close(WS_CLOSE_CONNECTION_LIMIT, WS_CLOSE_CONNECTION_LIMIT_REASON);
		assert.strictEqual(client.status, 'closed');
		assert.strictEqual(client.superseded, true);
		assert.strictEqual(client.revoked, false);
		assert.strictEqual(client.ws, null);
		assert.strictEqual(client.last_close_code, WS_CLOSE_CONNECTION_LIMIT);
		assert.strictEqual(client.last_close_reason, WS_CLOSE_CONNECTION_LIMIT_REASON);
		// closed and not trying — the same projection as a clean close
		assert.strictEqual(socket_status_to_async_status(client.status, client.revoked), 'initial');

		// reconnecting would supersede the newer socket in turn
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 1);
		assert.strictEqual(client.status, 'closed');
	});

	test('an explicit connect() reopens and clears superseded', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(WS_CLOSE_CONNECTION_LIMIT);
		assert.strictEqual(client.superseded, true);

		client.connect();
		assert.strictEqual(sockets.instances.length, 2);
		assert.strictEqual(client.superseded, false);
		assert.strictEqual(client.status, 'connecting');
		last_ws().fire_open();
		assert.strictEqual(client.status, 'connected');

		// the reconnect policy is intact — an ordinary close retries again
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(sockets.instances.length, 3);
	});

	test('a connection-limit close during a reconnect loop cancels it', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');

		// the retry's socket is the one the server supersedes — closed before it
		// opens, so the backoff counters are still raised
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		assert.strictEqual(client.reconnect_count, 1);
		last_ws().fire_close(WS_CLOSE_CONNECTION_LIMIT);
		assert.strictEqual(client.status, 'closed');
		assert.strictEqual(client.superseded, true);
		assert.strictEqual(client.reconnect_count, 0);
		assert.strictEqual(client.current_reconnect_delay, 0);

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 2);
	});

	test('only the connection-limit close sets superseded', () => {
		for (const code of [DEFAULT_CLOSE_CODE, 1006, WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT]) {
			const client = new FrontendWebsocketClient(TEST_URL, { reconnect: false });
			client.connect();
			last_ws().fire_open();
			last_ws().fire_close(code);
			assert.strictEqual(client.superseded, false, `code ${code}`);
		}

		const revoked = new FrontendWebsocketClient(TEST_URL);
		revoked.connect();
		last_ws().fire_open();
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(revoked.superseded, false);

		const disconnected = new FrontendWebsocketClient(TEST_URL);
		disconnected.connect();
		last_ws().fire_open();
		disconnected.disconnect();
		assert.strictEqual(disconnected.superseded, false);
	});

	test('rejects in-flight and queued requests with service_unavailable', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		// buffered before the socket opens, so still queued at the close
		const queued = client.request('queued', {});
		client.connect();
		// closes before `open`, so the queue was never flushed
		last_ws().fire_close(WS_CLOSE_CONNECTION_LIMIT);

		const queued_err = await assert_rejects(() => queued, /connection superseded/);
		assert.instanceOf(queued_err, ThrownJsonrpcError);
		assert.strictEqual(queued_err.code, JSONRPC_ERROR_CODES.service_unavailable);

		client.connect();
		last_ws().fire_open();
		const in_flight = client.request('in_flight', {});
		last_ws().fire_close(WS_CLOSE_CONNECTION_LIMIT);

		const in_flight_err = await assert_rejects(() => in_flight, /connection superseded/);
		assert.instanceOf(in_flight_err, ThrownJsonrpcError);
		assert.strictEqual(in_flight_err.code, JSONRPC_ERROR_CODES.service_unavailable);
	});

	test('disconnect() leaves superseded set — only connect() clears it', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(WS_CLOSE_CONNECTION_LIMIT);
		const queued = client.request('queued', {});

		// the client is already closed, so this only drops what buffered since
		client.disconnect();
		assert.strictEqual(client.superseded, true);
		assert.strictEqual(client.last_close_code, WS_CLOSE_CONNECTION_LIMIT);
		const err = await assert_rejects(() => queued, /client disconnected/);
		assert.instanceOf(err, ThrownJsonrpcError);
		assert.strictEqual(err.code, JSONRPC_ERROR_CODES.service_unavailable);

		client.connect();
		assert.strictEqual(client.superseded, false);
	});

	test('requests made while superseded queue and flush on the explicit connect()', async () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(WS_CLOSE_CONNECTION_LIMIT);

		// not `unauthenticated` like a revoked client — the credential is good
		const promise = client.request<string>('echo', { n: 1 });
		client.connect();
		last_ws().fire_open();
		const frame = JSON.parse(last_ws().sent[0]!);
		assert.strictEqual(frame.method, 'echo');
		last_ws().fire_message(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: 'ok' }));
		assert.strictEqual(await promise, 'ok');
	});
});

describe('a close that lands after its socket was torn down', () => {
	/** A connected client whose socket the server is closing, its close event not yet delivered. */
	const closing_client = () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		const old = last_ws();
		old.fire_open();
		old.readyState = MockWebSocket.CLOSING;
		return { client, old };
	};

	test("a server's revocation stops the socket opened since and every reconnect", async () => {
		const { client, old } = closing_client();
		client.connect();
		const reopened = last_ws();
		assert.notStrictEqual(reopened, old);
		const queued = client.request('echo', {});

		old.fire_close(WS_CLOSE_SESSION_REVOKED, 'revoked');
		assert.strictEqual(client.revoked, true);
		assert.strictEqual(client.status, 'closed');
		assert.strictEqual(client.ws, null);
		assert.strictEqual(client.last_close_code, WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(reopened.close_code, DEFAULT_CLOSE_CODE, 'the reopened socket is closed');
		await assert_rejects(() => queued, /session revoked/);

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 2, 'nothing reconnects');
		client.connect();
		assert.strictEqual(sockets.instances.length, 3, 'an explicit connect() reopens');
		assert.strictEqual(client.revoked, false);
	});

	test("a server's supersede stops the socket opened since, and connect() reopens", () => {
		const { client, old } = closing_client();
		client.connect();
		const reopened = last_ws();

		old.fire_close(WS_CLOSE_CONNECTION_LIMIT, WS_CLOSE_CONNECTION_LIMIT_REASON);
		assert.strictEqual(client.superseded, true);
		assert.strictEqual(client.revoked, false);
		assert.strictEqual(client.status, 'closed');
		assert.strictEqual(reopened.close_code, DEFAULT_CLOSE_CODE);
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 2, 'nothing reconnects');

		client.connect();
		assert.strictEqual(sockets.instances.length, 3);
		assert.strictEqual(client.superseded, false);
	});

	test('a revocation crossing the close a connect() sent is heard too', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		const old = last_ws();
		old.fire_open();
		client.connect();
		assert.strictEqual(old.close_code, DEFAULT_CLOSE_CODE);
		old.fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, true);
		assert.strictEqual(client.status, 'closed');
	});

	test('any other late code leaves the socket opened since alone', () => {
		const { client, old } = closing_client();
		client.connect();
		const reopened = last_ws();
		for (const code of [1006, WS_CLOSE_PERMISSION_REVOKED, WS_CLOSE_GOING_AWAY]) {
			old.dispatch('close', { code, reason: '', wasClean: false });
		}
		reopened.fire_open();
		assert.strictEqual(client.status, 'connected');
		assert.strictEqual(client.ws, reopened as unknown as WebSocket);
		assert.isNull(reopened.close_code);
		assert.strictEqual(client.revoked, false);
		assert.strictEqual(client.superseded, false);
	});

	test('a revocation crossing disconnect() is ignored, and connect() opens', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		const old = last_ws();
		old.fire_open();
		client.disconnect();
		assert.strictEqual(old.close_code, DEFAULT_CLOSE_CODE);
		old.fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, false);
		assert.strictEqual(client.status, 'closed');
		client.connect();
		assert.strictEqual(sockets.instances.length, 2);
		last_ws().fire_open();
		assert.strictEqual(client.status, 'connected');
	});

	test('a supersede crossing the close a connect() sent is the reconnect itself, ignored', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		const old = last_ws();
		old.fire_open();
		client.connect();
		const reopened = last_ws();
		old.fire_close(WS_CLOSE_CONNECTION_LIMIT, WS_CLOSE_CONNECTION_LIMIT_REASON);
		assert.strictEqual(client.superseded, false);
		assert.isNull(reopened.close_code);
		reopened.fire_open();
		assert.strictEqual(client.status, 'connected');
	});

	test("a disconnect() after a connect() drops the earlier socket's late listener too", () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		const first = last_ws();
		first.fire_open();
		client.connect();
		client.disconnect();
		first.fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, false);
		assert.strictEqual(client.status, 'closed');
		client.connect();
		assert.strictEqual(sockets.instances.length, 3);
		last_ws().fire_open();
		assert.strictEqual(client.status, 'connected');
	});

	test('a late revocation rejects the requests in flight on the socket opened since as revoked', async () => {
		const { client, old } = closing_client();
		client.connect();
		last_ws().fire_open();
		const in_flight = client.request('echo', {});
		old.fire_close(WS_CLOSE_SESSION_REVOKED);
		const error = await assert_rejects(() => in_flight, /session revoked/);
		assert.instanceOf(error, ThrownJsonrpcError);
		assert.strictEqual(error.code, JSONRPC_ERROR_CODES.unauthenticated);
	});

	test("a supersede on a socket the heartbeat closed is the client's own close crossing, ignored", () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, {
			heartbeat: { interval: 100, receive_timeout: 1_000 }
		});
		client.connect();
		const old = last_ws();
		old.fire_open();
		vi.advanceTimersByTime(1_200);
		assert.strictEqual(old.close_code, WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT);
		assert.strictEqual(old.readyState, MockWebSocket.CLOSING);
		client.connect();
		const reopened = last_ws();
		// the server evicted it for the reconnect before it read the heartbeat's close
		old.fire_close(WS_CLOSE_CONNECTION_LIMIT);
		assert.strictEqual(client.superseded, false);
		assert.isNull(reopened.close_code);
	});

	test('a stale supersede does not end the reconnect asked for after a supersede', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		const a = last_ws();
		a.fire_open();
		a.readyState = MockWebSocket.CLOSING;
		client.connect();
		const b = last_ws();
		b.fire_open();
		b.readyState = MockWebSocket.CLOSING;
		client.connect();
		a.fire_close(WS_CLOSE_CONNECTION_LIMIT);
		assert.strictEqual(client.superseded, true);
		// the user reconnects; B's supersede, sent before, arrives only now
		client.connect();
		const d = last_ws();
		d.fire_open();
		b.fire_close(WS_CLOSE_CONNECTION_LIMIT);
		assert.strictEqual(client.superseded, false);
		assert.isNull(d.close_code);
		assert.strictEqual(client.status, 'connected');
	});

	test('a stale revocation still ends the reconnect asked for after a supersede', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		const a = last_ws();
		a.fire_open();
		a.readyState = MockWebSocket.CLOSING;
		client.connect();
		const b = last_ws();
		b.fire_open();
		b.readyState = MockWebSocket.CLOSING;
		client.connect();
		a.fire_close(WS_CLOSE_CONNECTION_LIMIT);
		client.connect();
		last_ws().fire_open();
		b.fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, true);
		assert.strictEqual(client.status, 'closed');
	});

	/** A client with two old sockets closing, and a third opened since. */
	const two_closing = () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		const a = last_ws();
		a.fire_open();
		a.readyState = MockWebSocket.CLOSING;
		client.connect();
		const b = last_ws();
		b.fire_open();
		b.readyState = MockWebSocket.CLOSING;
		client.connect();
		return { client, a, b };
	};

	test('a supersede then a revocation leaves the client revoked, not superseded', async () => {
		const { client, a, b } = two_closing();
		a.fire_close(WS_CLOSE_CONNECTION_LIMIT);
		assert.strictEqual(client.superseded, true);
		const queued = client.request('echo', {});
		b.fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, true);
		assert.strictEqual(client.superseded, false);
		assert.strictEqual(client.last_close_code, WS_CLOSE_SESSION_REVOKED);
		await assert_rejects(() => queued, /session revoked/);
	});

	test('a revocation then a supersede leaves the client revoked, not superseded', () => {
		const { client, a, b } = two_closing();
		a.fire_close(WS_CLOSE_SESSION_REVOKED);
		b.fire_close(WS_CLOSE_CONNECTION_LIMIT);
		assert.strictEqual(client.revoked, true);
		assert.strictEqual(client.superseded, false);
		assert.strictEqual(client.last_close_code, WS_CLOSE_SESSION_REVOKED);
	});

	test('a stale revocation does not end the connect() asked for after a revocation', () => {
		const { client, a, b } = two_closing();
		a.fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, true);
		client.connect();
		const revived = last_ws();
		revived.fire_open();
		// B's revocation, sent before, arrives only now
		b.fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, false);
		assert.isNull(revived.close_code);
		assert.strictEqual(client.status, 'connected');
		// a socket dropped after the revival is still heard
		client.connect();
		revived.fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, true);
		assert.strictEqual(client.status, 'closed');
	});

	test('a close after disconnect() of a socket already closing is ignored too', () => {
		const { client, old } = closing_client();
		client.disconnect();
		old.fire_close(WS_CLOSE_CONNECTION_LIMIT);
		assert.strictEqual(client.superseded, false);
		client.connect();
		assert.strictEqual(sockets.instances.length, 2);
	});
});

describe('manual connect while reconnect is pending', () => {
	test('cancels the pending timer and opens immediately', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');

		// Manual connect while timer is pending should cancel it, not race.
		client.connect();
		assert.strictEqual(sockets.instances.length, 2);

		// Advance past where the original timer would have fired — no third socket.
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 2);
	});
});

describe('Symbol.dispose', () => {
	test('is equivalent to disconnect() for `using` support', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		const ws = last_ws();

		client[Symbol.dispose]();

		assert.strictEqual(ws.close_code, DEFAULT_CLOSE_CODE);
		assert.strictEqual(client.status, 'closed');
	});
});

describe('closed socket reference', () => {
	test('ws is nulled when server fires close', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		assert.ok(client.ws);

		last_ws().fire_close(1006);
		assert.isNull(client.ws);
	});
});

describe('close metadata', () => {
	test('server close populates last_close_time/code/reason', () => {
		const before = Date.now();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(1006, 'connection lost');

		assert.ok((client.last_close_time ?? 0) >= before);
		assert.strictEqual(client.last_close_code, 1006);
		assert.strictEqual(client.last_close_reason, 'connection lost');
	});

	test('revocation populates last_close_*', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED, 'session revoked');

		assert.strictEqual(client.last_close_code, WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.last_close_reason, 'session revoked');
		assert.strictEqual(client.revoked, true);
	});

	test('user disconnect populates last_close_* with given code', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		client.disconnect(4000);

		assert.strictEqual(client.last_close_code, 4000);
		assert.strictEqual(client.last_close_reason, '');
		assert.ok(client.last_close_time !== null);
	});

	test('disconnect with no active socket leaves prior metadata intact', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(1006, 'network');
		const prior_time = client.last_close_time;

		client.disconnect();
		assert.strictEqual(client.last_close_code, 1006);
		assert.strictEqual(client.last_close_reason, 'network');
		assert.strictEqual(client.last_close_time, prior_time);
	});

	test('force-reconnect via connect() records the prior close', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		client.connect(); // tears down the live socket with DEFAULT_CLOSE_CODE
		assert.strictEqual(client.last_close_code, DEFAULT_CLOSE_CODE);
		assert.strictEqual(client.last_close_reason, '');
	});
});

describe('counter resets', () => {
	test('disconnect resets reconnect_count and current_reconnect_delay', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.reconnect_count, 1);
		assert.strictEqual(client.current_reconnect_delay, DEFAULT_RECONNECT_DELAY);

		client.disconnect();
		assert.strictEqual(client.reconnect_count, 0);
		assert.strictEqual(client.current_reconnect_delay, 0);
	});

	test('revocation resets reconnect_count and current_reconnect_delay', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(1006);
		assert.ok(client.reconnect_count > 0);

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.reconnect_count, 0);
		assert.strictEqual(client.current_reconnect_delay, 0);
	});
});

describe('set_reconnect', () => {
	test('shorter new delay cuts in-flight wait short', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: { delay: 5000 } });
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.current_reconnect_delay, 5000);

		// 1 second in, user drops the policy to 500ms.
		vi.advanceTimersByTime(1000);
		client.set_reconnect({ delay: 500 });

		// Displayed delay reflects the new target (monotonically shortened).
		assert.strictEqual(client.current_reconnect_delay, 500);

		// Advancing by the new target fires reconnect; original 4000ms-left schedule is gone.
		vi.advanceTimersByTime(500);
		assert.strictEqual(sockets.instances.length, 2);
	});

	test('longer new delay does not extend in-flight wait', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: { delay: 1000 } });
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.current_reconnect_delay, 1000);

		// Raise the floor mid-wait — the in-flight timer stays on its original schedule.
		client.set_reconnect({ delay: 30000 });
		assert.strictEqual(client.current_reconnect_delay, 1000);

		vi.advanceTimersByTime(1000);
		assert.strictEqual(sockets.instances.length, 2);
	});

	test('new target already past elapsed reconnects immediately', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: { delay: 10000 } });
		client.connect();
		last_ws().fire_close(1006);

		// 8s elapsed of a 10s wait; new policy would only wait 5s → already past due.
		vi.advanceTimersByTime(8000);
		client.set_reconnect({ delay: 5000 });

		// Reconnect fires on next tick.
		vi.advanceTimersByTime(0);
		assert.strictEqual(sockets.instances.length, 2);
	});

	test('a wall clock step back does not move a waiting reconnect later', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: { delay: 10000 } });
		client.connect();
		last_ws().fire_close(1006);

		vi.advanceTimersByTime(7000);
		vi.setSystemTime(Date.now() - 3_600_000);
		client.set_reconnect({ delay: 8000 });

		vi.advanceTimersByTime(1000);
		assert.strictEqual(sockets.instances.length, 2);
	});

	test('a wall clock step forward does not hide a shorter delay', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: { delay: 10000 } });
		client.connect();
		last_ws().fire_close(1006);

		vi.setSystemTime(Date.now() + 3_600_000);
		client.set_reconnect({ delay: 5000 });

		vi.advanceTimersByTime(5000);
		assert.strictEqual(sockets.instances.length, 2);
	});

	test('policy change with no pending timer only affects future schedules', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_open();

		client.set_reconnect({ delay: 250 });

		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');
		assert.strictEqual(client.current_reconnect_delay, 250);
	});

	test('turning reconnect off during a pending wait cancels the timer', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');

		client.set_reconnect(false);
		assert.strictEqual(client.status, 'closed');
		assert.strictEqual(client.reconnect_count, 0);
		assert.strictEqual(client.current_reconnect_delay, 0);

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(sockets.instances.length, 1);
	});

	test('turning reconnect on after off does not synthesize a reconnect', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: false });
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'closed');

		client.set_reconnect(true);

		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY_MAX * 2);
		assert.strictEqual(client.status, 'closed');
		assert.strictEqual(sockets.instances.length, 1);
	});

	test('null/true restore defaults (missing fields = defaults, not keep-current)', () => {
		const client = new FrontendWebsocketClient(TEST_URL, {
			reconnect: { delay: 500, delay_max: 2000, factor: 3 }
		});
		client.set_reconnect(null);

		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.current_reconnect_delay, DEFAULT_RECONNECT_DELAY);
	});

	test('factor change takes effect on subsequent backoff steps', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.current_reconnect_delay, DEFAULT_RECONNECT_DELAY);

		client.set_reconnect({ factor: 4 });
		vi.advanceTimersByTime(DEFAULT_RECONNECT_DELAY);

		last_ws().fire_close(1006);
		// Uses new delay defaults (1000) and new factor (4): 1000 * 4^1 = 4000.
		assert.strictEqual(client.current_reconnect_delay, 4000);
	});

	test('revoked client ignores set_reconnect for scheduling side effects', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL);
		client.connect();
		last_ws().fire_close(WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.revoked, true);

		// Should not re-enable reconnects or open new sockets.
		client.set_reconnect({ delay: 100 });
		vi.advanceTimersByTime(1000);
		assert.strictEqual(sockets.instances.length, 1);
	});
});

describe('cancel_reconnect', () => {
	test('cancels a pending reconnect and transitions to closed', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: { delay: 5000 } });
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');
		assert.strictEqual(client.reconnect_count, 1);

		client.cancel_reconnect();
		assert.strictEqual(client.status, 'closed');
		assert.strictEqual(client.reconnect_count, 0);
		assert.strictEqual(client.current_reconnect_delay, 0);

		// No new socket opens even after the original delay would have elapsed.
		vi.advanceTimersByTime(10_000);
		assert.strictEqual(sockets.instances.length, 1);
	});

	test('does not disable auto-reconnect for future closes', () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: { delay: 100 } });
		client.connect();
		last_ws().fire_close(1006);
		client.cancel_reconnect();
		assert.strictEqual(client.status, 'closed');

		// Reopen manually — next unexpected close should still schedule a reconnect.
		client.connect();
		last_ws().fire_open();
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');
	});

	test('no-op when no reconnect is pending', () => {
		const client = new FrontendWebsocketClient(TEST_URL);
		// Never connected; status is 'initial'.
		client.cancel_reconnect();
		assert.strictEqual(client.status, 'initial');
	});

	test('preserves the durable queue for a later connect()', async () => {
		vi.useFakeTimers();
		const client = new FrontendWebsocketClient(TEST_URL, { reconnect: { delay: 5000 } });
		client.connect();
		last_ws().fire_close(1006);
		assert.strictEqual(client.status, 'reconnecting');

		// Enqueue while the reconnect timer is pending.
		const p = client.request<string>('delayed', {});

		client.cancel_reconnect();
		assert.strictEqual(client.status, 'closed');

		// Queue must survive the cancel — manual reconnect flushes it.
		client.connect();
		last_ws().fire_open();
		assert.strictEqual(last_ws().sent.length, 1);

		const frame = JSON.parse(last_ws().sent[0]!);
		assert.strictEqual(frame.method, 'delayed');
		last_ws().fire_message(make_response(frame.id, 'ok'));
		assert.strictEqual(await p, 'ok');
	});
});
