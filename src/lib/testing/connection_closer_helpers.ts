import './assert_dev_env.ts';

import { assert } from 'vitest';

import type { ConnectionCloser, ConnectionCloseTarget } from '../actions/connection_closer.ts';

/** A recorded `ConnectionCloser` call: the target of a `close_connections`, or `{kind: 'all'}` for a `close_all_connections`. */
export type RecordedClose = ConnectionCloseTarget | { kind: 'all' };

export interface RecordingCloser {
	closer: ConnectionCloser;
	calls: Array<RecordedClose>;
}

/**
 * Create a `ConnectionCloser` that records each call into `calls` and closes
 * nothing. Every call reports one connection closed, which a caller that counts
 * closes, such as the auth cleanup, adds to its total.
 *
 * To see a handler's closes, add the closer to the backend's
 * `deps.connection_closer` (`RealtimeCloser.add`), or build the action
 * factory's deps with it.
 */
export const create_recording_closer = (): RecordingCloser => {
	const calls: Array<RecordedClose> = [];
	const closer: ConnectionCloser = {
		close_connections: (target) => {
			calls.push(target);
			return 1;
		},
		close_all_connections: () => {
			calls.push({ kind: 'all' });
			return 1;
		}
	};
	return { closer, calls };
};

/** Assert that a recorded call deep-equals `expected`. An `undefined` call fails, so pass `calls[0]` as it is. */
export const assert_close_call = (
	call: RecordedClose | undefined,
	expected: RecordedClose
): void => {
	assert.ok(call, 'expected a recorded close call');
	assert.deepEqual(call, expected);
};
