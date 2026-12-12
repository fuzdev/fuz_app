/**
 * Tests for `actions/hub_fanout.ts` — a consumer's published frame. The twin
 * of the Rust `fuz_realtime` `hub::fanout` unit tests.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { publish_frame } from '#lib/actions/hub_fanout.ts';

describe('publish_frame', () => {
	test('refuses every reserved prefix', () => {
		const reserved = ['presence_', 'room_'];
		for (const method of ['room_member_left', 'presence_joined']) {
			assert.deepEqual(
				publish_frame(reserved, method, {}),
				{ ok: false, error: 'reserved_method' },
				method
			);
		}
		assert.deepEqual(publish_frame(reserved, 'cord_event', { a: 1 }), {
			ok: true,
			value: '{"jsonrpc":"2.0","method":"cord_event","params":{"a":1}}'
		});
	});
});
