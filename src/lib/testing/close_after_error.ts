import './assert_dev_env.ts';

/**
 * `close_after_error`, in a module of its own that imports no vitest, so code
 * that runs outside a test can use it.
 *
 * @module
 */

import { to_error_message } from '@fuzdev/fuz_util/error.ts';

/**
 * Run `close` after a step failed with `error`, then rethrow `error`, so cleaning
 * up never hides the failure.
 *
 * @param close - releases what was acquired before the step failed
 * @throws AggregateError when `close` fails too: `error`, then the close's failure, under the message of `error`
 */
export const close_after_error = async (
	close: () => Promise<void>,
	error: unknown
): Promise<never> => {
	try {
		await close();
	} catch (close_error) {
		throw new AggregateError([error, close_error], to_error_message(error));
	}
	throw error;
};
