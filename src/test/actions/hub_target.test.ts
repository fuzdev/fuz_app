/**
 * Tests for `actions/hub_target.ts` — what an eviction names. The twin of
 * the Rust `fuz_realtime` `hub::target` unit tests.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { evict_target_key, evict_target_matches } from '#lib/actions/hub_target.ts';
import { create_uuid } from '#lib/primitive_schemas.ts';

describe('evict_target_matches', () => {
	test('matches by actor, key, and scope', () => {
		const actor = create_uuid();
		const other = create_uuid();
		const target = { kind: 'actor_in_scope', actor_id: actor, scope: 'group' } as const;
		assert.ok(evict_target_matches(target, actor, 'group', 'a'));
		assert.ok(!evict_target_matches(target, actor, 'elsewhere', 'a'));
		assert.ok(!evict_target_matches(target, actor, null, 'a'));
		assert.ok(!evict_target_matches(target, other, 'group', 'a'));
		assert.ok(evict_target_matches({ kind: 'scope', scope: 'group' }, other, 'group', 'b'));
		assert.ok(!evict_target_matches({ kind: 'scope', scope: 'group' }, other, null, 'a'));
		assert.ok(evict_target_matches({ kind: 'key', key: 'a' }, other, null, 'a'));
		assert.ok(!evict_target_matches({ kind: 'key', key: 'a' }, other, null, 'b'));
		const in_key = { kind: 'actor_in_key', actor_id: actor, key: 'a' } as const;
		assert.ok(evict_target_matches(in_key, actor, 'elsewhere', 'a'));
		assert.ok(!evict_target_matches(in_key, actor, null, 'b'));
		assert.ok(!evict_target_matches(in_key, other, null, 'a'));
		assert.ok(evict_target_matches({ kind: 'actor', actor_id: actor }, actor, null, 'a'));
	});

	test('evict_target_key is the one key named', () => {
		assert.strictEqual(evict_target_key({ kind: 'key', key: 'a' }), 'a');
		assert.strictEqual(
			evict_target_key({ kind: 'actor_in_key', actor_id: create_uuid(), key: 'a' }),
			'a'
		);
		assert.strictEqual(evict_target_key({ kind: 'actor', actor_id: create_uuid() }), null);
		assert.strictEqual(evict_target_key({ kind: 'scope', scope: 'group' }), null);
	});
});
