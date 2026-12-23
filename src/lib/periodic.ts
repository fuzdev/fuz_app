/**
 * The loop for a long-running process's upkeep, such as an expiry sweep: one
 * pass at startup, then one per interval, until stopped.
 *
 * ```ts
 * const temp_sweep = start_periodic('temp sweep', 60 * 60 * 1000, () => sweep_temps(root), log);
 * // … serve …
 * // on shutdown, before what the pass uses is torn down
 * await temp_sweep.stop();
 * ```
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

/**
 * The longest interval `start_periodic` accepts: the largest delay a timer
 * honors (a signed 32-bit count of milliseconds, about 24.8 days). Past it
 * `setTimeout` fires after one millisecond instead, which would turn a long
 * interval into a pass loop.
 */
export const PERIODIC_INTERVAL_MS_MAX = 2 ** 31 - 1;

export interface PeriodicTask {
	/**
	 * End the schedule. No pass starts once this is called, and the returned
	 * promise resolves when the pass in progress, if any, has finished. It
	 * never rejects. Await it before tearing down what the pass uses (the
	 * database, say). The wait has no bound of its own, so a shutdown with a
	 * deadline races it. Safe to call more than once.
	 *
	 * Never await it inside the pass: the two wait on each other forever, and so
	 * does every other `stop` call.
	 */
	stop: () => Promise<void>;
}

/**
 * Run `pass` now, then once per `interval_ms`, until `stop` is called.
 *
 * - **Startup pass.** The first pass starts before this returns; later passes
 *   follow one `interval_ms` apart, start to start.
 * - **A slow pass delays the schedule.** Passes never overlap, and a pass that
 *   overruns its interval pushes the next one back: the next pass starts when
 *   the slow one ends, the one after a full `interval_ms` later — no burst of
 *   catch-up passes.
 * - **A failed pass is logged, never fatal.** A pass that throws or rejects
 *   is logged at `warn` with `name` and the error, and the loop goes on to the
 *   next interval.
 *
 * The timer is unref'd where the runtime hands back a timer object (Node,
 * Bun), so a task nobody stopped does not hold the process open.
 *
 * Twin of the Rust spine's `fuz_sys::periodic::spawn_periodic`, with the same
 * schedule. Shutdown differs, because a promise can't be dropped: the Rust task
 * drops a pass in progress when its token is cancelled.
 *
 * @param interval_ms - milliseconds between the start of one pass and the start of the next
 * @param pass - one pass; its resolved value is ignored
 * @throws Error if `interval_ms` is not a positive finite number or exceeds `PERIODIC_INTERVAL_MS_MAX`, before any pass starts
 */
export const start_periodic = (
	name: string,
	interval_ms: number,
	pass: () => Promise<unknown>,
	log: Logger
): PeriodicTask => {
	if (!Number.isFinite(interval_ms) || interval_ms <= 0 || interval_ms > PERIODIC_INTERVAL_MS_MAX) {
		throw new Error(
			`start_periodic (${name}): interval_ms must be a positive number of milliseconds no greater than ${
				PERIODIC_INTERVAL_MS_MAX
			}, got ${interval_ms}`
		);
	}

	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let in_progress: Promise<void> | null = null;

	const run_pass = async (): Promise<void> => {
		try {
			await pass();
		} catch (error) {
			// the error object itself, so the log carries its stack and cause
			log.warn(`${name} pass failed:`, error);
		}
	};

	// One pass plus the timer for the next one's earliest start. The next pass
	// starts when both have happened — the interval elapsed and this pass
	// finished — whichever comes last, so passes never overlap and an overrun
	// delays the schedule by exactly its length.
	const start_pass = (): void => {
		let due = false;
		let finished = false;
		timer = setTimeout(() => {
			timer = null;
			due = true;
			if (finished) start_pass();
		}, interval_ms);
		// allow the process to exit even if the timer is still pending
		if (typeof timer === 'object' && 'unref' in timer) {
			timer.unref();
		}
		// set before the pass runs, so a `stop` from its synchronous part waits for it
		const { promise, resolve } = Promise.withResolvers<void>();
		in_progress = promise;
		void run_pass()
			// `run_pass` rejects only if the logger itself throws; swallowed so
			// nothing surfaces as an unhandled rejection
			.catch(() => {})
			.finally(() => {
				in_progress = null;
				finished = true;
				resolve();
				if (due && !stopped) start_pass();
			});
	};
	start_pass();

	return {
		stop: async (): Promise<void> => {
			stopped = true;
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
			await in_progress;
		}
	};
};
