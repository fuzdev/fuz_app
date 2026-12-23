import '../assert_dev_env.ts';

/**
 * `with_legible_setup_failure`, which makes a vitest `globalSetup`'s failure say
 * what failed. The shipped factories (`create_cross_backend_global_setup`,
 * `create_dual_spawn_global_setup`) wrap the setups they return; wrap your own
 * when it does work around theirs.
 *
 * @module
 */

import { inspect } from 'node:util';

/** A thrown value that is no `Error`, as JSON, or as `inspect` prints it when JSON has no form for it. */
const format_thrown_value = (value: unknown): string => {
	try {
		// `undefined` for a function or a symbol, whatever its type says
		return JSON.stringify(value) ?? inspect(value);
	} catch {
		return inspect(value);
	}
};

/** An error's message and its `cause` chain, one per line. */
const format_error_chain = (err: unknown): string => {
	const lines: Array<string> = [];
	let current: unknown = err;
	while (current !== undefined && lines.length < 8) {
		lines.push(current instanceof Error ? current.message : format_thrown_value(current));
		current = current instanceof Error ? current.cause : undefined;
	}
	return lines.join('\n  caused by: ');
};

/** The errors a wrapper made, so a setup wrapped twice reports once. */
const legible_errors: WeakSet<Error> = new WeakSet();

/**
 * Wrap a global setup so a failure says what failed. Vitest prints a global
 * setup's thrown error by mapping its stack through vite's module runner,
 * which throws on the setup module's frames (`code.charCodeAt is not a
 * function`, then "No test files found") and hides the error itself. The
 * wrapper writes the error and its cause chain to stderr, then rethrows it as
 * a plain `Error` carrying that text and no frames to map. A failure an inner
 * wrapper already made legible passes through as it is.
 *
 * @param label - names the setup in the message
 * @param setup - the global setup to wrap
 * @returns the setup, its failures legible
 */
export const with_legible_setup_failure =
	<A extends Array<unknown>, R>(label: string, setup: (...args: A) => Promise<R>) =>
	async (...args: A): Promise<R> => {
		try {
			return await setup(...args);
		} catch (err) {
			if (err instanceof Error && legible_errors.has(err)) throw err;
			const message = `${label} global setup failed: ${format_error_chain(err)}`;
			process.stderr.write(`${message}\n`);
			const legible = new Error(message);
			legible.stack = message;
			legible_errors.add(legible);
			throw legible;
		}
	};
