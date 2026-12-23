// @vitest-environment jsdom

/**
 * Tests for `testing/mock_websocket.ts`. `FrontendWebsocketClient` runs over it
 * in `src/test/actions/socket.svelte*.test.ts`; this pins the install itself.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { install_mock_websocket, MockWebSocket } from '#lib/testing/mock_websocket.ts';

describe('install_mock_websocket', () => {
	test('records each socket constructed, and restore puts the original back', () => {
		const original = globalThis.WebSocket;
		const install = install_mock_websocket();
		try {
			assert.throws(() => install.last(), /no WebSocket constructed/);
			const ws = new WebSocket('ws://a.fuz.dev/ws');
			assert.ok(ws instanceof MockWebSocket);
			assert.strictEqual(install.last(), ws);
			assert.strictEqual(install.instances.length, 1);
			assert.strictEqual(WebSocket.OPEN, 1);
			install.throw_on_construct = true;
			assert.throws(() => new WebSocket('ws://a.fuz.dev/ws'), /construct failure/);
			assert.strictEqual(install.instances.length, 1);
		} finally {
			install.restore();
		}
		assert.strictEqual(globalThis.WebSocket, original);
	});

	test('each install records its own sockets', () => {
		const first = install_mock_websocket();
		assert.ok(new WebSocket('ws://a.fuz.dev/ws'));
		first.restore();
		const second = install_mock_websocket();
		try {
			assert.strictEqual(second.instances.length, 0);
		} finally {
			second.restore();
		}
	});
});

describe('MockWebSocket', () => {
	test('the test plays the server; close() fires no close event', () => {
		const ws = new MockWebSocket('ws://a.fuz.dev/ws');
		const events: Array<string> = [];
		const on_message = (e: MessageEvent) => events.push(`message ${e.data}`);
		ws.addEventListener('open', () => events.push('open'));
		ws.addEventListener('message', on_message);
		ws.addEventListener('close', (e: CloseEvent) => events.push(`close ${e.code} ${e.reason}`));
		ws.fire_open();
		assert.strictEqual(ws.readyState, MockWebSocket.OPEN);
		ws.send('hi');
		ws.fire_message('yo');
		ws.removeEventListener('message', on_message);
		ws.fire_message('unheard');
		ws.close(4000, 'bye');
		assert.strictEqual(ws.close_code, 4000);
		assert.strictEqual(ws.close_reason, 'bye');
		assert.strictEqual(ws.readyState, MockWebSocket.CLOSING, 'closing until the close event');
		ws.fire_close(4001, 'revoked');
		assert.strictEqual(ws.readyState, MockWebSocket.CLOSED);
		assert.deepEqual(ws.sent, ['hi']);
		assert.deepEqual(events, ['open', 'message yo', 'close 4001 revoked']);
	});

	test('close() without a reason records an empty one', () => {
		const ws = new MockWebSocket('ws://a.fuz.dev/ws');
		assert.strictEqual(ws.close_reason, null);
		ws.close();
		assert.strictEqual(ws.close_code, 1000);
		assert.strictEqual(ws.close_reason, '');
	});

	// codes convert as WebIDL's `[Clamp] unsigned short` does before the check:
	// NaN is 0, out-of-range values clamp, fractions round ties-to-even
	test.each([1001, 1006, 2999, 5000, 0, -1, 65536, NaN, Infinity, 999.4, 4999.5])(
		'close code %s throws InvalidAccessError and closes nothing',
		(code) => {
			const ws = new MockWebSocket('ws://a.fuz.dev/ws');
			ws.fire_open();
			try {
				ws.close(code);
				assert.fail(`expected close(${code}) to throw`);
			} catch (error) {
				assert.ok(error instanceof DOMException, String(error));
				assert.strictEqual(error.name, 'InvalidAccessError');
			}
			assert.strictEqual(ws.readyState, MockWebSocket.OPEN);
			assert.strictEqual(ws.close_code, null);
		}
	);

	test.each([
		[1000, 1000],
		[3000, 3000],
		[4999, 4999],
		[999.5, 1000],
		[3000.5, 3000],
		[3001.5, 3002],
		[4999.4, 4999]
	])('close code %s closes with %s', (code, expected) => {
		const ws = new MockWebSocket('ws://a.fuz.dev/ws');
		ws.fire_open();
		ws.close(code);
		assert.strictEqual(ws.close_code, expected);
		assert.strictEqual(ws.readyState, MockWebSocket.CLOSING);
	});

	// the platform's `EventTarget` over the same listeners says what a browser does
	test('dispatches to the listeners there when the event fired, as an EventTarget does', () => {
		const run = (
			target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
			fire: () => void
		): Array<string> => {
			const calls: Array<string> = [];
			const removed = (): void => void calls.push('removed');
			const replaced = (): void => void calls.push('replaced');
			const kept = (): void => void calls.push('kept');
			const readded = (): void => {
				calls.push('readded');
				// bounded, so a dispatch that reaches it again fails rather than hangs
				if (calls.length > 10) return;
				target.removeEventListener('open', readded);
				target.addEventListener('open', readded);
			};
			target.addEventListener('open', () => {
				calls.push('first');
				target.removeEventListener('open', removed);
				target.removeEventListener('open', replaced);
				target.addEventListener('open', replaced);
				target.addEventListener('open', () => void calls.push('added'));
				// already there, so this changes nothing
				target.addEventListener('open', kept);
			});
			target.addEventListener('open', removed);
			target.addEventListener('open', replaced);
			target.addEventListener('open', readded);
			target.addEventListener('open', kept);
			fire();
			return calls;
		};
		const event_target = new EventTarget();
		const expected = run(event_target, () => event_target.dispatchEvent(new Event('open')));
		assert.deepEqual(expected, ['first', 'readded', 'kept']);
		const ws = new MockWebSocket('ws://a.fuz.dev/ws');
		assert.deepEqual(
			run(ws, () => ws.fire_open()),
			expected
		);
	});

	test('close() on a socket closing or closed changes nothing, but still refuses a bad code', () => {
		const ws = new MockWebSocket('ws://a.fuz.dev/ws');
		ws.fire_open();
		ws.close(4000, 'first');
		ws.close(4001, 'second');
		assert.strictEqual(ws.close_code, 4000);
		assert.strictEqual(ws.close_reason, 'first');
		assert.throws(() => ws.close(1001), DOMException);

		const closed_by_server = new MockWebSocket('ws://a.fuz.dev/ws');
		closed_by_server.fire_open();
		closed_by_server.fire_close(4001, 'revoked');
		closed_by_server.close();
		assert.strictEqual(closed_by_server.close_code, null);
		assert.strictEqual(closed_by_server.close_reason, null);
		assert.strictEqual(closed_by_server.readyState, MockWebSocket.CLOSED);
	});

	test('close_throws makes close throw', () => {
		const ws = new MockWebSocket('ws://a.fuz.dev/ws');
		ws.close_throws = true;
		assert.throws(() => ws.close(), /close failure/);
	});
});
