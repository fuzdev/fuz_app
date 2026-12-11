/**
 * Tests for `actions/hub_watchers.ts` — a key's watchers and the bound on a
 * connection's watches. The twin of the Rust `fuz_realtime` `hub::watchers`
 * unit tests.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { watch_batch_fits, WatchBudget, Watchers } from '#lib/actions/hub_watchers.ts';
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

	test('a reserve counts each added key once and every entry', () => {
		const watching = new Set(['a']);
		assert.ok(watch_batch_fits(watching, ['a', 'b'], 2));
		assert.ok(!watch_batch_fits(watching, ['b', 'c'], 2));
		// a repeat adds nothing but still counts against the batch's length
		assert.ok(watch_batch_fits(new Set(), ['b', 'b'], 2));
		assert.ok(!watch_batch_fits(new Set(), ['b', 'b', 'b'], 2));
	});

	test('an admit counts what each connection adds', () => {
		const [one, two] = [create_uuid(), create_uuid()];
		const watching = new Set(['a']);
		const budget: WatchBudget<string> = new WatchBudget();
		budget.add(one, watching, 'a');
		budget.add(one, watching, 'b');
		budget.add(one, watching, 'b');
		budget.add(two, new Set(), 'b');
		const counts = (id: string): number => (id === one ? 1 : 0);
		assert.ok(budget.fits(2, counts));
		budget.add(one, watching, 'c');
		assert.ok(!budget.fits(2, counts));
	});
});
