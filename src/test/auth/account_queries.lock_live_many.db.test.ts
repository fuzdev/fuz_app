/**
 * `query_account_lock_live_many`: which of the named accounts it locks, and
 * how strongly. No spine write takes it (they take
 * `query_account_lock_live_parties`), so nothing else would notice its lock
 * going missing.
 *
 * @module
 */

import { assert, test } from 'vitest';

import type { Db } from '#lib/db/db.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import {
	query_account_lock_live_many,
	query_account_soft_delete,
	query_actor_soft_delete
} from '#lib/auth/account_queries.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';

import { describe_db, describe_pg } from '../db_fixture.ts';

const MISSING = '00000000-0000-0000-0000-0000000000ff' as Uuid;

const create_account_id = async (db: Db, username: string): Promise<Uuid> =>
	(await create_test_account_with_actor(db, { username })).account.id;

describe_db('query_account_lock_live_many', (get_db) => {
	test('answers the live accounts named, not a missing or tombstoned one', async () => {
		const db = get_db();
		const a = await create_account_id(db, 'many_a');
		const b = await create_account_id(db, 'many_b');
		const { account, actor } = await create_test_account_with_actor(db, {
			username: 'many_deleted'
		});
		const deleted = account.id;
		await create_account_id(db, 'many_unnamed');
		await query_account_soft_delete({ db }, deleted, null);
		await query_actor_soft_delete({ db }, actor.id, null);

		const lock = (ids: Array<Uuid>) =>
			db.transaction((tx) => query_account_lock_live_many({ db: tx }, ids));
		assert.deepStrictEqual(await lock([b, a, a, deleted, MISSING]), new Set([a, b]));
		assert.deepStrictEqual(await lock([]), new Set());
	});
});

describe_pg('query_account_lock_live_many, against another connection', (get_db) => {
	test('blocks a delete of the accounts it locked, and not another share lock', async () => {
		const db = get_db();
		const locked = await create_account_id(db, 'many_locked');
		const unnamed = await create_account_id(db, 'many_free');
		// `NOWAIT` fails at once on a row another transaction holds
		const probe = async (id: Uuid, strength: string): Promise<'free' | 'held'> => {
			try {
				await db.query(`SELECT id FROM account WHERE id = $1 FOR ${strength} NOWAIT`, [id]);
				return 'free';
			} catch (error) {
				assert.strictEqual((error as { code?: string }).code, '55P03');
				return 'held';
			}
		};
		await db.transaction(async (tx) => {
			await query_account_lock_live_many({ db: tx }, [locked]);
			// the lock a delete's `UPDATE` of the row takes
			assert.strictEqual(await probe(locked, 'NO KEY UPDATE'), 'held');
			assert.strictEqual(await probe(locked, 'SHARE'), 'free');
			assert.strictEqual(await probe(unnamed, 'NO KEY UPDATE'), 'free');
		});
	});
});
