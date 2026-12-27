/**
 * The handler a server process binds to SIGINT and SIGTERM. The whole shutdown is bounded, and
 * its exit code says whether it went well.
 *
 * Free of any server framework, like `server/shutdown_drain.ts`, whose report it reads. The
 * Rust spine's servers get theirs from `serve_until_shutdown`
 * (`fuz_actions/src/server/serve.rs`).
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { PERIODIC_INTERVAL_MS_MAX } from '../periodic.ts';
import {
	DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
	shutdown_gave_up,
	type ShutdownDrainGivenUp
} from './shutdown_drain.ts';

/**
 * Default bound on a whole shutdown, after which the process exits `1` regardless
 * (`ShutdownHandlerOptions.timeout_ms`). It is a backstop for what the app server's drain bound
 * doesn't cover, such as a listener that never drains or a pool close waiting on a
 * checked-out client.
 *
 * Twice the drain's default, since a backstop equal to the drain bound could fire first and cut
 * off the log of what the drain gave up on.
 */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2 * DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;

export interface ShutdownHandlerOptions {
	/** Stop accepting new connections at once; resolves once the listener has drained. */
	stop_listening: () => Promise<void>;
	/** Close the app, as `AppServer.close` does; resolves what its drain gave up on. */
	close: () => Promise<ShutdownDrainGivenUp>;
	/** End the process with `code`. */
	exit: (code: number) => void;
	log: Logger;
	/**
	 * Bound on the whole shutdown, in milliseconds. Keep it longer than
	 * `AppServerOptions.shutdown_drain_timeout_ms`. Capped at `PERIODIC_INTERVAL_MS_MAX`.
	 * @default DEFAULT_SHUTDOWN_TIMEOUT_MS
	 */
	timeout_ms?: number;
}

/**
 * Run `step` to its settled result, a synchronous throw included; never
 * rejects.
 */
const settle = async <T>(step: () => Promise<T>): Promise<PromiseSettledResult<T>> => {
	try {
		return { status: 'fulfilled', value: await step() };
	} catch (reason) {
		return { status: 'rejected', reason };
	}
};

/**
 * Create the handler a server process binds to SIGINT and SIGTERM. Call it on every signal, not
 * only the first.
 *
 * The first signal starts `stop_listening` and `close` together, then exits `0` once both
 * finish. It exits `1` when either fails, when the drain gave up on work still running, or
 * after `timeout_ms`. A failed close or a give-up exits without waiting for the listener,
 * whose drain a given-up request would hold open.
 *
 * A second signal during the shutdown exits `1` at once.
 *
 * @returns the signal handler, which rejects only when `exit` throws
 */
export const create_shutdown_handler = (options: ShutdownHandlerOptions): (() => Promise<void>) => {
	const { stop_listening, close, exit, log, timeout_ms = DEFAULT_SHUTDOWN_TIMEOUT_MS } = options;
	// a timer past the longest delay fires at once, which would cut the shutdown off
	const bound_ms = Math.min(timeout_ms, PERIODIC_INTERVAL_MS_MAX);
	let shutting_down = false;
	return async () => {
		if (shutting_down) {
			log.error('second signal during shutdown — exiting now');
			exit(1);
			return;
		}
		shutting_down = true;
		log.info('shutting down...');
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timed_out = new Promise<'timed_out'>((resolve) => {
			timer = setTimeout(() => resolve('timed_out'), bound_ms);
		});
		// both started before either is awaited; `settle` turns a synchronous
		// throw into a rejection of that step alone
		const listening = settle(stop_listening);
		const closed = await Promise.race([settle(close), timed_out]);
		if (closed === 'timed_out') {
			log.error(`shutdown timed out after ${bound_ms} ms`);
			exit(1);
			return;
		}
		if (closed.status === 'rejected' || shutdown_gave_up(closed.value)) {
			clearTimeout(timer);
			if (closed.status === 'rejected') {
				log.error('shutdown failed:', closed.reason);
			}
			// otherwise `AppServer.close` has logged what it gave up on
			exit(1);
			return;
		}
		const listened = await Promise.race([listening, timed_out]);
		clearTimeout(timer);
		if (listened === 'timed_out') {
			log.error(`shutdown timed out after ${bound_ms} ms`);
			exit(1);
			return;
		}
		const failed = listened.status === 'rejected';
		if (failed) {
			log.error('shutdown failed:', listened.reason);
		}
		exit(failed ? 1 : 0);
	};
};
