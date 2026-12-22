import '../assert_dev_env.ts';

/**
 * Cleanups that stop what this process spawned — a backend, a `pglet_server` —
 * when the process exits or is told to end by a signal.
 *
 * Every spawner registers here, and none installs a signal handler of its own:
 * a handler that ends the process by re-raising the signal keeps every later
 * handler from running, so two of them leave the second's child running.
 *
 * @module
 */

/** The signals that end the process once the cleanups have run. */
const EXIT_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Where the process's cleanups are held. On `globalThis` rather than in module
 * scope, so the projects of one vitest process share the one set, and its one
 * handler per signal, whether or not they share this module's instance.
 */
const EXIT_CLEANUPS_KEY = '__fuz_app_exit_cleanups';

const install_exit_cleanups = (): Set<() => void> => {
	const cleanups: Set<() => void> = new Set();
	const run_all = (): void => {
		// latest first, so a backend is stopped before the database it runs over
		for (const cleanup of [...cleanups].reverse()) {
			try {
				cleanup();
			} catch (error) {
				console.error('an exit cleanup failed:', error);
			}
		}
		cleanups.clear();
	};
	process.on('exit', run_all);
	for (const signal of EXIT_SIGNALS) {
		process.on(signal, () => {
			run_all();
			// restore the default action and re-raise, so the process ends by the signal
			process.removeAllListeners(signal);
			process.kill(process.pid, signal);
		});
	}
	return cleanups;
};

/**
 * Run `cleanup` when this process exits, or is sent `SIGINT`, `SIGTERM` or
 * `SIGHUP`, which still ends it by that signal. Each runs once, the latest
 * registered first, and one that throws is logged and doesn't stop the rest. A
 * `SIGKILL` runs none.
 *
 * @param cleanup - synchronous: the process doesn't wait for a promise
 * @returns unregisters `cleanup`
 */
export const register_exit_cleanup = (cleanup: () => void): (() => void) => {
	const holder = globalThis as unknown as Record<string, Set<() => void> | undefined>;
	const cleanups = (holder[EXIT_CLEANUPS_KEY] ??= install_exit_cleanups());
	cleanups.add(cleanup);
	return () => {
		cleanups.delete(cleanup);
	};
};
