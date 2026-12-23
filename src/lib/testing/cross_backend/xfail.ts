import '../assert_dev_env.ts';

/**
 * Expected failures for gaps deferred by design. The case runs, and passes while
 * it fails the tracked way, where a `.skip` would say nothing once the gap
 * closed. An in-scope gap gets no marker and fails as a normal red `test`.
 *
 * Sibling to `test_if` in `testing/cross_backend/capabilities.ts`.
 *
 * @module
 */

import { test } from 'vitest';

/**
 * What the tracked failure looks like: a `RegExp` tested against the thrown
 * error's message (`String(error)` for a non-`Error`), or a predicate over
 * the thrown value.
 */
export type XfailMatcher = RegExp | ((error: unknown) => boolean);

/** A tracked gap: its id, why it is deferred, and the failure it shows. */
export interface XfailMarker {
	/**
	 * Descriptive id of the tracked gap (e.g. `'audit-log-sse-rust-spine'`) —
	 * a feature/behavior name, not a process/milestone label.
	 */
	readonly tracking_id: string;
	/** Why the case is deferred-by-design. */
	readonly reason: string;
	/**
	 * The failure the gap shows; any other failure is red.
	 *
	 * A `RegExp` reads the message alone, and assertions such as
	 * `assert.strictEqual` shorten a long value in theirs. To match on the end of
	 * one, throw the text with `assert.fail`.
	 */
	readonly fails_with: XfailMatcher;
}

/** Whether `error`, the value a body threw, is the failure `matcher` describes. */
export const xfail_matches = (matcher: XfailMatcher, error: unknown): boolean => {
	if (typeof matcher === 'function') return matcher(error);
	const message = error instanceof Error ? error.message : String(error);
	// a copy, since with a `g` or `y` flag `test` reads and writes `lastIndex`
	return new RegExp(matcher).test(message);
};

/**
 * Run `fn` as an expected failure: resolves when it throws the tracked failure.
 *
 * @throws Error naming `marker.tracking_id` when `fn` succeeds (the gap closed),
 *   when it throws anything else (the original as `cause`), or when the matcher
 *   throws (the matcher's error as `cause`)
 */
export const run_xfail = async (
	marker: XfailMarker,
	fn: () => void | Promise<void>
): Promise<void> => {
	try {
		await fn();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		let matched: boolean;
		try {
			matched = xfail_matches(marker.fails_with, error);
		} catch (matcher_error) {
			// a throwing matcher would otherwise surface alone, with no tracking id
			// and the body's failure lost
			throw new Error(
				`xfail_until ${marker.tracking_id}: the fails_with matcher threw on the body's ` +
					`failure (${message}): ${
						matcher_error instanceof Error ? matcher_error.message : String(matcher_error)
					}`,
				{ cause: matcher_error }
			);
		}
		if (matched) return;
		throw new Error(
			`xfail_until ${marker.tracking_id}: failed, but not with the tracked failure ` +
				`(${String(marker.fails_with)}): ${message}`,
			{ cause: error }
		);
	}
	throw new Error(
		`xfail_until ${marker.tracking_id}: gap closed — the body passed; remove the marker`
	);
};

/**
 * Register `fn` as an expected-failure test. Passes while `fn` throws the
 * tracked failure; **fails** on any other failure, and once `fn` succeeds
 * (signalling the gap closed and the marker should be removed).
 *
 * @param name - the test's label, which `marker`'s id and reason are appended to
 */
export const xfail_until = (
	marker: XfailMarker,
	name: string,
	fn: () => void | Promise<void>
): void => {
	test(`${name} [xfail_until ${marker.tracking_id}: ${marker.reason}]`, () =>
		run_xfail(marker, fn));
};
