/**
 * Tests for `register_action_ws`'s receive timeout, the server heartbeat.
 *
 * @module
 */

import { afterEach, describe, assert, test, vi } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	DEFAULT_WS_RECEIVE_TIMEOUT,
	WS_RECEIVE_TIMEOUT_MAX
} from '#lib/actions/register_action_ws.ts';
import {
	WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT,
	WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT_REASON,
	WS_CLOSE_SESSION_REVOKED
} from '#lib/actions/transports.ts';
import { INBOUND_BYTES_BUDGET_PER_PROCESS, MAX_JSON_TOKENS } from '#lib/http/inbound_budget.ts';

import { build_harness } from './register_action_ws_test_helpers.ts';

describe('register_action_ws receive timeout', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	test('DEFAULT_WS_RECEIVE_TIMEOUT is 60 s', () => {
		// the Rust spine's `DEFAULT_WS_RECEIVE_TIMEOUT` — a client tunes its heartbeat to either
		assert.strictEqual(DEFAULT_WS_RECEIVE_TIMEOUT, 60_000);
	});

	test('silent socket past timeout closes with 4003 (server heartbeat timeout)', async () => {
		vi.useFakeTimers();
		// tick interval = max(100, timeout/2) = 100 — the first tick after
		// open evaluates silence and closes.
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: 200
		});
		await h.on_open();
		assert.strictEqual(h.fake.closes.length, 0);

		vi.advanceTimersByTime(250);

		assert.strictEqual(h.fake.closes.length, 1);
		assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT);
		assert.strictEqual(h.fake.closes[0]!.reason, WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT_REASON);
	});

	test('incoming message resets the receive-silence window', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: (input) => ({ value: (input as { value: string }).value }) },
			receive_timeout: 400
		});
		await h.on_open();

		// Just before the first tick at t=200, drive a message.
		vi.advanceTimersByTime(150);
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } });

		// Advance past the original threshold (400ms). Without the activity
		// reset, tick at t=400 would have closed (silence=400). With reset at
		// t=150, silence at t=400 is only 250 — still alive.
		vi.advanceTimersByTime(250);
		assert.strictEqual(h.fake.closes.length, 0);

		// Advance to the new threshold from the message — silence 400 from t=150.
		vi.advanceTimersByTime(400);
		assert.strictEqual(h.fake.closes.length, 1);
		assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT);
	});

	test('a wall clock step neither closes a live socket nor keeps a silent one open', async () => {
		for (const step of [3_600_000, -3_600_000]) {
			vi.useFakeTimers();
			const h = await build_harness({
				handlers: { echo: () => ({ value: 'x' }) },
				receive_timeout: 400
			});
			await h.on_open();

			vi.setSystemTime(Date.now() + step);
			vi.advanceTimersByTime(399);
			assert.strictEqual(h.fake.closes.length, 0, `step ${step}: closed inside the timeout`);

			vi.advanceTimersByTime(200);
			assert.deepStrictEqual(
				h.fake.closes.map((close) => close.code),
				[WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT],
				`step ${step}: closed past the timeout`
			);
			vi.useRealTimers();
		}
	});

	test('cold-start grace — no close before timeout elapses since open', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: 400
		});
		await h.on_open();

		// Any tick firing before silence reaches timeout must leave the socket open.
		vi.advanceTimersByTime(399);
		assert.strictEqual(h.fake.closes.length, 0);

		// Once past the threshold, the next tick closes.
		vi.advanceTimersByTime(200);
		assert.strictEqual(h.fake.closes.length, 1);
		assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT);
	});

	test('a receive_timeout that is not positive or past the timer max throws at registration', async () => {
		for (const receive_timeout of [
			0,
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			WS_RECEIVE_TIMEOUT_MAX + 1
		]) {
			await assert_rejects(
				() => build_harness({ handlers: {}, receive_timeout }),
				/receive_timeout must be a positive number of ms up to 2147483647/
			);
		}
	});

	test('a max_message_bytes whose one message could pass the process byte budget throws at registration', async () => {
		// the largest cap whose worst charge fits: its bytes plus every token's estimate
		const largest = INBOUND_BYTES_BUDGET_PER_PROCESS - MAX_JSON_TOKENS * 256;
		await build_harness({ handlers: {}, max_message_bytes: largest });
		await assert_rejects(
			() => build_harness({ handlers: {}, max_message_bytes: largest + 1 }),
			/max_message_bytes for \/ws: .* past the process's in-flight budget/
		);
	});

	test('a max_message_bytes that is not a safe integer 0 or more throws at registration', async () => {
		for (const max_message_bytes of [NaN, -1, 1.5, Infinity]) {
			await assert_rejects(
				() => build_harness({ handlers: {}, max_message_bytes }),
				/max_message_bytes for \/ws must be a safe integer 0 or more/
			);
		}
		await build_harness({ handlers: {}, max_message_bytes: 0 });
	});

	test('WS_RECEIVE_TIMEOUT_MAX itself registers', async () => {
		// the longest delay a timer honors — 2³¹ − 1 ms
		assert.strictEqual(WS_RECEIVE_TIMEOUT_MAX, 2 ** 31 - 1);
		await build_harness({ handlers: {}, receive_timeout: WS_RECEIVE_TIMEOUT_MAX });
	});

	test('receive_timeout: null disables the timer (silent socket stays open)', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: null
		});
		await h.on_open();

		vi.advanceTimersByTime(10_000);

		assert.strictEqual(h.fake.closes.length, 0);
	});

	test('a socket revoked in the tick after admission starts no receive timer', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: 200
		});
		// `onOpen` admits synchronously here and resumes a microtask later; a
		// revocation lands in between
		const opening = h.on_open();
		assert.strictEqual(
			h.registry.close_connections({ kind: 'account', account_id: 'acct-test' as never }),
			1
		);
		await opening;

		vi.advanceTimersByTime(2000);

		assert.deepStrictEqual(
			h.fake.closes.map((close) => close.code),
			[WS_CLOSE_SESSION_REVOKED],
			'no receive timeout fires on a socket that already ended'
		);
		assert.strictEqual(vi.getTimerCount(), 0, 'and no interval is left running');
	});

	test('onClose leaves no receive timer behind on a socket that ended before it', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: 200
		});
		const opening = h.on_open();
		h.registry.close_connections({ kind: 'account', account_id: 'acct-test' as never });
		await opening;

		await h.on_close();

		assert.strictEqual(vi.getTimerCount(), 0);
		const closes = h.fake.closes.length;
		vi.advanceTimersByTime(2000);
		assert.strictEqual(h.fake.closes.length, closes);
	});

	test('timer is stopped on close', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: 400
		});
		await h.on_open();
		await h.on_close();

		// If the timer were still live, the next tick would record a close —
		// assert none is recorded.
		vi.advanceTimersByTime(1000);
		assert.strictEqual(h.fake.closes.length, 0);
	});
});
