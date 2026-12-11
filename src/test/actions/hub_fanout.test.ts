/**
 * Tests for `actions/hub_fanout.ts` — a consumer's published frame. The twin
 * of the Rust `fuz_realtime` `hub::fanout` unit tests.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { publish_frame } from '#lib/actions/hub_fanout.ts';

describe('publish_frame', () => {
	test('refuses the reserved prefix', () => {
		assert.deepEqual(publish_frame('room_', 'room_member_left', {}), {
			ok: false,
			error: 'reserved_method'
		});
		assert.deepEqual(publish_frame('room_', 'cord_event', { a: 1 }), {
			ok: true,
			value: '{"jsonrpc":"2.0","method":"cord_event","params":{"a":1}}'
		});
	});
});
