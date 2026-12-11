/**
 * Tests for `actions/hub_watchers.ts` — a key's watchers. The twin of the
 * Rust `fuz_realtime` `hub::watchers` unit tests.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { Watchers } from '#lib/actions/hub_watchers.ts';
import { create_uuid } from '#lib/primitive_schemas.ts';

describe('Watchers', () => {
	test('admit takes the newest actor and scope per connection', () => {
		const watchers = new Watchers();
		const [one, two] = [create_uuid(), create_uuid()];
		const [first, second] = [create_uuid(), create_uuid()];
		watchers.admit(one, first, null);
		watchers.admit(two, first, null);
		watchers.admit(one, second, 'group');
		assert.deepEqual([...watchers.connections()], [one, two]);
		assert.deepEqual(watchers.matching({ kind: 'scope', scope: 'group' }, 'a'), [one]);
		assert.deepEqual([...watchers.of_actors(new Set([second]))], [one]);
		const removed = watchers.remove([one]);
		assert.strictEqual(removed.length, 1);
		assert.strictEqual(removed[0]!.actor_id, second);
		assert.ok(!watchers.is_empty);
		watchers.remove([two]);
		assert.ok(watchers.is_empty);
	});
});
