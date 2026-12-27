/**
 * `create_shutdown_handler`: which code each way a shutdown ends exits with, what it logs,
 * and that nothing after the first exit exits again.
 *
 * @module
 */

import { assert, describe, test, vi } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';
import { RecordingLogger } from '@fuzdev/fuz_util/recording_logger.ts';

import { PERIODIC_INTERVAL_MS_MAX } from '#lib/periodic.ts';
import type { ShutdownDrainGivenUp } from '#lib/server/shutdown_drain.ts';
import { create_shutdown_handler } from '#lib/server/shutdown_signals.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

/** The report of a close that drained everything. */
const DRAINED: ShutdownDrainGivenUp = { requests: 0, audit_writes: 0, upkeep: 0 };

/** A step the test settles by hand, recording that it started. */
const create_step = <T = void>() => {
	const { promise, resolve } = Promise.withResolvers<T>();
	return { step: vi.fn(() => promise), resolve };
};

describe('create_shutdown_handler', () => {
	test('stops the listener and closes the app together, then exits 0', async () => {
		const listener = create_step();
		const app = create_step<ShutdownDrainGivenUp>();
		const log = new RecordingLogger();
		const exits: Array<number> = [];
		const shutdown = create_shutdown_handler({
			stop_listening: listener.step,
			close: app.step,
			exit: (code) => exits.push(code),
			log
		});

		const done = shutdown();
		// the drain is not awaited before the close: live sockets hold it open
		assert.strictEqual(listener.step.mock.calls.length, 1);
		assert.strictEqual(app.step.mock.calls.length, 1);
		app.resolve(DRAINED);
		// a macrotask flushes every microtask the settled close queued
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepStrictEqual(exits, [], 'waits for the drain too');
		listener.resolve();
		await done;
		assert.deepStrictEqual(exits, [0]);
		assert.deepStrictEqual(log.texts(), ['shutting down...']);
	});

	test('a failed close exits 1 without waiting for the drain, and is logged', async () => {
		expect_logged_error('shutdown failed: Error: close failed');
		const log = new RecordingLogger();
		const exits: Array<number> = [];
		const boom = new Error('close failed');
		const listener = create_step();
		const shutdown = create_shutdown_handler({
			stop_listening: listener.step,
			close: () => Promise.reject(boom),
			exit: (code) => exits.push(code),
			log
		});
		await shutdown();
		assert.deepStrictEqual(exits, [1]);
		assert.deepStrictEqual(log.texts('error'), ['shutdown failed: Error: close failed']);
	});

	test('a close whose drain gave up exits 1 without waiting for the drain', async () => {
		for (const given_up of [
			{ ...DRAINED, requests: 1 },
			{ ...DRAINED, audit_writes: 1 },
			{ ...DRAINED, upkeep: 1 }
		]) {
			const log = new RecordingLogger();
			const exits: Array<number> = [];
			// a given-up request's connection holds the listener's drain open
			const listener = create_step();
			const shutdown = create_shutdown_handler({
				stop_listening: listener.step,
				close: () => Promise.resolve(given_up),
				exit: (code) => exits.push(code),
				log
			});
			await shutdown();
			assert.deepStrictEqual(exits, [1], JSON.stringify(given_up));
		}
	});

	test('a failed listener stop exits 1 after the close settles, and is logged', async () => {
		expect_logged_error('shutdown failed: Error: listener stop failed');
		const log = new RecordingLogger();
		const exits: Array<number> = [];
		const boom = new Error('listener stop failed');
		const close = vi.fn(() => Promise.resolve(DRAINED));
		const shutdown = create_shutdown_handler({
			stop_listening: () => Promise.reject(boom),
			close,
			exit: (code) => exits.push(code),
			log
		});
		await shutdown();
		assert.strictEqual(close.mock.calls.length, 1, 'the app still closed');
		assert.deepStrictEqual(exits, [1]);
		assert.deepStrictEqual(log.texts('error'), ['shutdown failed: Error: listener stop failed']);
	});

	test('a second signal during shutdown exits 1 at once', async () => {
		expect_logged_error('second signal during shutdown — exiting now');
		const listener = create_step();
		const app = create_step<ShutdownDrainGivenUp>();
		const log = new RecordingLogger();
		const exits: Array<number> = [];
		const shutdown = create_shutdown_handler({
			stop_listening: listener.step,
			close: app.step,
			exit: (code) => exits.push(code),
			log
		});

		const first = shutdown();
		await shutdown();
		assert.deepStrictEqual(exits, [1], 'the second signal did not wait for the first');
		assert.strictEqual(app.step.mock.calls.length, 1, 'and closed nothing twice');
		assert.deepStrictEqual(log.texts('error'), ['second signal during shutdown — exiting now']);
		listener.resolve();
		app.resolve(DRAINED);
		await first;
	});

	test('a stop_listening that throws synchronously still closes the app and exits 1', async () => {
		expect_logged_error('shutdown failed: Error: listener stop threw');
		const log = new RecordingLogger();
		const exits: Array<number> = [];
		const boom = new Error('listener stop threw');
		const close = vi.fn(() => Promise.resolve(DRAINED));
		const shutdown = create_shutdown_handler({
			stop_listening: () => {
				throw boom;
			},
			close,
			exit: (code) => exits.push(code),
			log
		});
		await shutdown();
		assert.strictEqual(close.mock.calls.length, 1, 'the app still closed');
		assert.deepStrictEqual(exits, [1]);
		assert.deepStrictEqual(log.texts('error'), ['shutdown failed: Error: listener stop threw']);
	});

	test('a step that never settles exits 1 after the timeout', async () => {
		expect_logged_error('shutdown timed out after 500 ms');
		vi.useFakeTimers();
		try {
			const listener = create_step();
			const log = new RecordingLogger();
			const exits: Array<number> = [];
			const shutdown = create_shutdown_handler({
				stop_listening: listener.step,
				close: () => Promise.resolve(DRAINED),
				exit: (code) => exits.push(code),
				log,
				timeout_ms: 500
			});
			const done = shutdown();
			await vi.advanceTimersByTimeAsync(499);
			assert.deepStrictEqual(exits, [], 'not before the timeout');
			await vi.advanceTimersByTimeAsync(1);
			await done;
			assert.deepStrictEqual(exits, [1]);
			assert.deepStrictEqual(log.texts('error'), ['shutdown timed out after 500 ms']);
			// a step that settles after the timeout never exits again
			listener.resolve();
			await vi.advanceTimersByTimeAsync(0);
			assert.deepStrictEqual(exits, [1], 'no late exit');
		} finally {
			vi.useRealTimers();
		}
	});

	test('a close that never settles exits 1 after the timeout', async () => {
		expect_logged_error('shutdown timed out after 500 ms');
		vi.useFakeTimers();
		try {
			const app = create_step<ShutdownDrainGivenUp>();
			const log = new RecordingLogger();
			const exits: Array<number> = [];
			const shutdown = create_shutdown_handler({
				stop_listening: () => Promise.resolve(),
				close: app.step,
				exit: (code) => exits.push(code),
				log,
				timeout_ms: 500
			});
			const done = shutdown();
			await vi.advanceTimersByTimeAsync(499);
			assert.deepStrictEqual(exits, [], 'not before the timeout');
			await vi.advanceTimersByTimeAsync(1);
			await done;
			assert.deepStrictEqual(exits, [1]);
			assert.deepStrictEqual(log.texts('error'), ['shutdown timed out after 500 ms']);
			// a close that settles after the timeout never exits again
			app.resolve(DRAINED);
			await vi.advanceTimersByTimeAsync(0);
			assert.deepStrictEqual(exits, [1], 'no late exit');
		} finally {
			vi.useRealTimers();
		}
	});

	test('a timeout past the longest timer delay still waits for the steps', async () => {
		for (const timeout_ms of [2 ** 31, Infinity]) {
			const log = new RecordingLogger();
			const exits: Array<number> = [];
			const shutdown = create_shutdown_handler({
				stop_listening: () => Promise.resolve(),
				// long enough for a timer that fires at once to win
				close: async () => {
					await wait(20);
					return DRAINED;
				},
				exit: (code) => exits.push(code),
				log,
				timeout_ms
			});
			await shutdown();
			assert.deepStrictEqual(exits, [0], String(timeout_ms));
			assert.deepStrictEqual(log.texts('error'), [], String(timeout_ms));
		}
	});

	test('a capped timeout logs the bound it waited', async () => {
		const text = `shutdown timed out after ${PERIODIC_INTERVAL_MS_MAX} ms`;
		expect_logged_error(text);
		vi.useFakeTimers();
		try {
			for (const hung of ['stop_listening', 'close'] as const) {
				const log = new RecordingLogger();
				const exits: Array<number> = [];
				const shutdown = create_shutdown_handler({
					stop_listening: hung === 'stop_listening' ? create_step().step : () => Promise.resolve(),
					close:
						hung === 'close'
							? create_step<ShutdownDrainGivenUp>().step
							: () => Promise.resolve(DRAINED),
					exit: (code) => exits.push(code),
					log,
					timeout_ms: Infinity
				});
				const done = shutdown();
				await vi.advanceTimersByTimeAsync(PERIODIC_INTERVAL_MS_MAX);
				await done;
				assert.deepStrictEqual(exits, [1], hung);
				assert.deepStrictEqual(log.texts('error'), [text], hung);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	test('the timeout is cleared when the steps settle first', async () => {
		vi.useFakeTimers();
		try {
			const log = new RecordingLogger();
			const exits: Array<number> = [];
			const shutdown = create_shutdown_handler({
				stop_listening: () => Promise.resolve(),
				close: () => Promise.resolve(DRAINED),
				exit: (code) => exits.push(code),
				log,
				timeout_ms: 500
			});
			await shutdown();
			assert.deepStrictEqual(exits, [0]);
			assert.strictEqual(vi.getTimerCount(), 0, 'no timer left pending');
			await vi.advanceTimersByTimeAsync(1000);
			assert.deepStrictEqual(exits, [0], 'no late exit');
		} finally {
			vi.useRealTimers();
		}
	});
});
