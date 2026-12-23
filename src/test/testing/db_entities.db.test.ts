/**
 * `create_test_account_with_actor` stores the username lowercased, for the
 * account and its actor, as the `account_username_lowercase` CHECK requires.
 * Actors added by `create_test_extra_actor` list in insert order.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { query_actors_by_account } from '#lib/auth/account_queries.ts';
import {
	create_test_account_with_actor,
	create_test_extra_actor
} from '#lib/testing/db_entities.ts';

import { describe_db } from '../db_fixture.ts';

describe_db('create_test_account_with_actor', (get_db) => {
	test('a mixed-case username comes back lowercased', async () => {
		const { account, actor } = await create_test_account_with_actor(get_db(), {
			username: 'Mixed_Entity_User'
		});
		assert.strictEqual(account.username, 'mixed_entity_user');
		assert.strictEqual(actor.name, 'mixed_entity_user');
	});
});

describe_db('create_test_extra_actor', (get_db) => {
	test('extras list after the first actor, in insert order, when the clock is behind it', async () => {
		const db = get_db();
		const { account, actor } = await create_test_account_with_actor(db, { username: 'multi' });
		// a clock that hasn't passed the newest actor, as when PGlite's repeats a millisecond
		await db.query(
			`UPDATE actor SET created_at = clock_timestamp() + INTERVAL '1 hour' WHERE id = $1`,
			[actor.id]
		);
		const inserted = [actor.id];
		for (const name of ['extra_c', 'extra_a', 'extra_b']) {
			inserted.push((await create_test_extra_actor(db, account.id, name)).id);
		}
		const listed = await query_actors_by_account({ db }, account.id);
		assert.deepEqual(
			listed.map((a) => a.id),
			inserted
		);
	});
});
