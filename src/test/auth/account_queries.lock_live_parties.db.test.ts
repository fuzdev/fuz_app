/**
 * `query_account_lock_live_parties` on every driver: which account rows it
 * locks for accounts named by id and through their actors, and what its
 * `LockedParties` answers for missing, tombstoned, duplicate and mixed
 * inputs. Its locking statement resolves actors inside an `IN (… UNION ALL …)`
 * over `unnest`, a shape nothing else in the spine runs, so the matrix pins it
 * on each engine. The races it orders are pinned through its callers
 * (`account_delete.races.db.test.ts`, `cell_grant_actions.races.db.test.ts`).
 *
 * @module
 */

import { describe, assert, test } from 'vitest';

import type { Db } from '#lib/db/db.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import {
	query_account_lock_live_parties,
	query_account_soft_delete,
	query_actor_soft_delete,
	query_create_actor,
	LockedParties
} from '#lib/auth/account_queries.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';

import { describe_db } from '../db_fixture.ts';

const MISSING = '00000000-0000-0000-0000-0000000000ff' as Uuid;

/** Run the helper in a transaction of its own, as its callers do. */
const lock = (
	db: Db,
	input: { account_ids?: Array<Uuid>; actor_ids?: Array<Uuid> }
): Promise<LockedParties> =>
	db.transaction((tx) => query_account_lock_live_parties({ db: tx }, input));

const sorted = (ids: Iterable<string>): Array<string> => [...ids].sort();

describe_db(
	'query_account_lock_live_parties',
	(get_db) => {
		describe('the accounts it locks', () => {
			test('accounts by id, by actor, and mixed lock the live union, each once', async () => {
				const db = get_db();
				const a = await create_test_account_with_actor(db, { username: 'party_a' });
				const b = await create_test_account_with_actor(db, { username: 'party_b' });
				const c = await create_test_account_with_actor(db, { username: 'party_c' });

				const by_id = await lock(db, { account_ids: [a.account.id, b.account.id] });
				assert.deepStrictEqual(
					sorted(by_id.live_account_ids),
					sorted([a.account.id, b.account.id])
				);

				const by_actor = await lock(db, { actor_ids: [b.actor.id, c.actor.id] });
				assert.deepStrictEqual(
					sorted(by_actor.live_account_ids),
					sorted([b.account.id, c.account.id])
				);

				// `a` named directly and through its actor, `b` twice by id
				const mixed = await lock(db, {
					account_ids: [a.account.id, b.account.id, b.account.id],
					actor_ids: [a.actor.id, c.actor.id]
				});
				assert.deepStrictEqual(
					sorted(mixed.live_account_ids),
					sorted([a.account.id, b.account.id, c.account.id])
				);
				assert.strictEqual(mixed.live_account_ids.size, 3, 'each account once');
				for (const party of [a, b, c]) {
					assert.ok(mixed.account_is_live(party.account.id));
					assert.ok(mixed.actor_is_live(party.actor.id));
				}
			});

			test('both lists empty locks nothing and runs no statement', async () => {
				const no_db = new Proxy({} as Db, {
					get: () => {
						throw new Error('no statement expected');
					}
				});
				const parties = await query_account_lock_live_parties({ db: no_db }, {});
				assert.strictEqual(parties.live_account_ids.size, 0);
				assert.deepStrictEqual(parties.actors, []);
				const explicit = await query_account_lock_live_parties(
					{ db: no_db },
					{ account_ids: [], actor_ids: [] }
				);
				assert.strictEqual(explicit.live_account_ids.size, 0);
			});

			test('a missing account and a missing actor lock nothing', async () => {
				const db = get_db();
				const parties = await lock(db, { account_ids: [MISSING], actor_ids: [MISSING] });
				assert.strictEqual(parties.live_account_ids.size, 0);
				assert.ok(!parties.account_is_live(MISSING));
				assert.ok(!parties.actor_is_live(MISSING));
				assert.strictEqual(parties.actor_account_id(MISSING), null);
				assert.deepStrictEqual(parties.account_live_actor_ids(MISSING), []);
			});

			test('a tombstoned account is not locked, by id or through its actor', async () => {
				const db = get_db();
				const live = await create_test_account_with_actor(db, { username: 'party_live' });
				const gone = await create_test_account_with_actor(db, { username: 'party_gone' });
				assert.ok(await query_actor_soft_delete({ db }, gone.actor.id, null));
				assert.ok(await query_account_soft_delete({ db }, gone.account.id, null));

				const parties = await lock(db, {
					account_ids: [gone.account.id, live.account.id],
					actor_ids: [gone.actor.id]
				});
				assert.deepStrictEqual([...parties.live_account_ids], [live.account.id]);
				assert.ok(!parties.account_is_live(gone.account.id));
				assert.ok(!parties.actor_is_live(gone.actor.id));
				assert.strictEqual(
					parties.actor_account_id(gone.actor.id),
					gone.account.id,
					'a named actor binds to its account whatever its liveness'
				);
				assert.deepStrictEqual(parties.account_live_actor_ids(gone.account.id), []);
			});
		});

		describe('the actors it reads', () => {
			test('a tombstoned actor on a live account is not live, its account still locked', async () => {
				const db = get_db();
				const a = await create_test_account_with_actor(db, { username: 'party_tomb' });
				const second = await query_create_actor({ db }, a.account.id, 'second');
				assert.ok(await query_actor_soft_delete({ db }, second.id, null));

				const parties = await lock(db, { actor_ids: [second.id] });
				assert.ok(parties.account_is_live(a.account.id));
				assert.ok(!parties.actor_is_live(second.id));
				assert.strictEqual(parties.actor_account_id(second.id), a.account.id);
				assert.deepStrictEqual(
					parties.account_live_actor_ids(a.account.id),
					[a.actor.id],
					'the live actor of the locked account, not the tombstoned one'
				);
			});

			test('account_live_actor_ids lists a live account’s live actors oldest first', async () => {
				const db = get_db();
				const a = await create_test_account_with_actor(db, { username: 'party_many' });
				const newer = await query_create_actor({ db }, a.account.id, 'newer');
				const older = await query_create_actor({ db }, a.account.id, 'older');
				const gone = await query_create_actor({ db }, a.account.id, 'gone');
				// distinct stamps, in an order the insert order doesn't give
				for (const [id, created_at] of [
					[a.actor.id, '2026-01-01T00:00:00Z'],
					[newer.id, '2026-01-03T00:00:00Z'],
					[older.id, '2026-01-02T00:00:00Z'],
					[gone.id, '2025-12-31T00:00:00Z']
				] as const) {
					await db.query(`UPDATE actor SET created_at = $2::timestamptz WHERE id = $1`, [
						id,
						created_at
					]);
				}
				assert.ok(await query_actor_soft_delete({ db }, gone.id, null));

				const parties = await lock(db, { account_ids: [a.account.id] });
				assert.deepStrictEqual(parties.account_live_actor_ids(a.account.id), [
					a.actor.id,
					older.id,
					newer.id
				]);
				assert.ok(!parties.actor_is_live(gone.id), 'unnamed, read as an actor of the account');
				// an actor read only as its account's is still answered
				assert.strictEqual(parties.actor_account_id(newer.id), a.account.id);
			});

			test('an actor named twice and through its account is read once', async () => {
				const db = get_db();
				const a = await create_test_account_with_actor(db, { username: 'party_dup' });
				const parties = await lock(db, {
					account_ids: [a.account.id],
					actor_ids: [a.actor.id, a.actor.id]
				});
				assert.deepStrictEqual(
					parties.actors.map((actor) => actor.id),
					[a.actor.id]
				);
				assert.strictEqual(parties.actors[0]!.live, true);
			});
		});
	},
	{
		exclude_db_invariants: {
			actor_tombstone_disagrees_with_account:
				'a test tombstones one actor by query, without the account delete that tombstones both'
		}
	}
);
