/**
 * What the async slot and state suites share: a promise that rejects when a
 * signal fires, and a slot error's code.
 *
 * Not itself a test file — no `.test.` infix means vitest does not pick
 * it up. Mirrors the pattern in ../auth/notification_helpers.ts and
 * the other `_test_helpers.ts` siblings.
 *
 * @module
 */

import type { RequestError } from '#lib/ui/request_error.ts';

/**
 * A slot's `RequestError` reduced to what a test asserts: a failed response's
 * `code`, else the kind (`'rate_limited'`, `'connection'`, `'unexpected'`),
 * `null` with none.
 */
export const request_error_code = (error: RequestError | null): string | null => {
	if (error === null) return null;
	return error.kind === 'response' ? error.code : error.kind;
};

/**
 * Promise that rejects when `signal` aborts. Use as the slot callback
 * body to exercise the abort path without resolving the underlying work.
 */
export const signal_rejection = <T>(signal: AbortSignal): Promise<T> =>
	new Promise<T>((_, reject) => {
		signal.addEventListener(
			'abort',
			() => {
				const reason: unknown = signal.reason;
				reject(reason instanceof Error ? reason : new Error(String(reason)));
			},
			{ once: true }
		);
	});
