/**
 * A cell write naming an actor while that actor's account is purged.
 *
 * `cell.created_by`, `cell.updated_by` and `cell_grant.granted_by` carry no
 * foreign key, so a write naming a purged actor neither waits on the purge
 * nor fails after it, and the purge's cascade writes no cell. The purge
 * is its account `DELETE` (`query_purge_account`).
 *
 * On every driver, a cell grant by a granter purged after its request was
 * authorized is written, and so is a cell whose creator was. On real `pg` only
 * (`FUZ_TEST_POSTGRES_URL`), the two transactions open at once: an owner's
 * first edit of their own cell across their purge, the purge's cascade pinned
 * by a third transaction holding the owner's grant, and a purge across a
 * create by the account held uncommitted. The in-memory drivers have one
 * connection, so the second transaction would queue behind the first whatever
 * it locks. The same create through `cell_create` and `cell_clone` is in
 * `auth/cell_actions.purge_races.db.test.ts`.
 *
 * Twin of the Rust `fuz_cell` `tests/cell_purge_races.rs`.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { query_create_account_with_actor, query_purge_account } from '#lib/auth/account_queries.ts';
import { query_cell_create, query_cell_get, query_cell_update } from '#lib/db/cell_queries.ts';
import { query_cell_grant_create } from '#lib/db/cell_grant_queries.ts';
import type { Db } from '#lib/db/db.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db, describe_pg } from '../cell_db_fixture.ts';
import { settled_flag, until_lock_waiters, until_lock_waiters_or } from '../lock_race.ts';

const account = async (db: Db, username: string) => {
	const { account, actor } = await query_create_account_with_actor(
		{ db },
		{ username, password_hash: 'hash' }
	);
	return { account_id: account.id, actor_id: actor.id };
};

describe_db('a cell write naming a purged actor', (get_db) => {
	// The stamp carries no foreign key, so the insert doesn't fail on it (`23503`
	// with one).
	test('a cell grant by a purged granter is written', async () => {
		const db = get_db();
		const granter = await account(db, 'cell_race_granter');
		const grantee = await account(db, 'cell_race_grantee');
		const cell = await query_cell_create({ db }, { data: {}, kind: 'note' });
		assert.ok(await query_purge_account({ db }, granter.account_id), 'the granter is purged');
		const grant = await query_cell_grant_create(
			{ db },
			{
				cell_id: cell.id,
				level: 'viewer',
				principal: { kind: 'actor', actor_id: grantee.actor_id },
				granted_by: granter.actor_id
			}
		);
		assert.strictEqual(grant.granted_by, granter.actor_id, 'the stamp names the purged granter');
	});

	test('a cell by a purged creator is written', async () => {
		const db = get_db();
		const creator = await account(db, 'cell_race_creator');
		assert.ok(await query_purge_account({ db }, creator.account_id), 'the creator is purged');
		const cell = await query_cell_create(
			{ db },
			{ data: {}, kind: 'note', created_by: creator.actor_id }
		);
		assert.strictEqual(cell.created_by, creator.actor_id, 'the byline names the purged creator');
	});
});

describe_pg('a cell write across a purge of its actor', (get_db) => {
	// The owner's grant pinned, so the purge waits in its cascade, past its
	// delete of the owner's actor; the edit then writes the cell and stamps
	// `updated_by` with the owner's actor. With foreign keys on the two columns, the
	// edit would wait on the deleted actor while holding the cell, whose `created_by`
	// the cascade would then set null: a deadlock. They have none, so both commit
	// and both columns keep the purged actor's id.
	test("an owner's first edit of their cell across their purge: both commit", async () => {
		const db = get_db();
		const owner = await account(db, 'cell_race_owner');
		const pinned = (
			await db.query<{ id: string }>(
				`INSERT INTO role_grant (actor_id, role) VALUES ($1, 'cell_race_role') RETURNING id`,
				[owner.actor_id]
			)
		)[0]!.id;
		const cell = await query_cell_create(
			{ db },
			{ data: { v: 1 }, kind: 'note', created_by: owner.actor_id }
		);
		assert.strictEqual(cell.updated_by, null, "the owner's edit is the first");

		const locked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const pin = db.transaction(async (tx) => {
			await tx.query(`SELECT id FROM role_grant WHERE id = $1 FOR UPDATE`, [pinned]);
			locked.resolve();
			await release.promise;
		});
		await locked.promise;
		try {
			const purged = db.transaction((tx) => query_purge_account({ db: tx }, owner.account_id));
			await until_lock_waiters(db, 1, 'the purge waits on the pinned grant');
			const edited = db
				.transaction((tx) =>
					query_cell_update({ db: tx }, cell.id, { data: { v: 2 }, updated_by: owner.actor_id })
				)
				.then(
					(value) => ({ ok: true as const, value }),
					(error: unknown) => ({ ok: false as const, error })
				);
			await until_lock_waiters_or(
				db,
				2,
				settled_flag(edited),
				'the edit neither waits nor finishes'
			);
			release.resolve();
			await pin;
			const edit = await edited;
			assert.ok(edit.ok, `the edit: ${String(edit.ok || edit.error)}`);
			assert.strictEqual(edit.value?.updated_by, owner.actor_id, 'the edit stamped the owner');
			assert.ok(await purged, 'the purge');
		} finally {
			// released on a failure too, so no later test waits on its row lock
			release.resolve();
		}
		const after = await query_cell_get({ db }, cell.id);
		assert.ok(after, 'the cell stands');
		assert.strictEqual(after.created_by, owner.actor_id, "the byline keeps the purged actor's id");
		assert.strictEqual(after.updated_by, owner.actor_id, "the stamp keeps the purged actor's id");
		assert.deepStrictEqual(after.data, { v: 2 }, 'the edit stands');
	}, 30_000);

	// With a foreign key on `created_by`, the insert would hold the creator's actor
	// row and the purge would wait on it, then set the committed cell's byline null.
	test('a purge across an uncommitted create by the account: neither waits, both commit', async () => {
		const db = get_db();
		const creator = await account(db, 'cell_race_creating');
		const created = Promise.withResolvers<Uuid>();
		const release = Promise.withResolvers<void>();
		const create = db.transaction(async (tx) => {
			const cell = await query_cell_create(
				{ db: tx },
				{ data: {}, kind: 'note', created_by: creator.actor_id }
			);
			created.resolve(cell.id);
			await release.promise;
		});
		create.catch((error: unknown) => created.reject(error));
		try {
			const id = await created.promise;
			const purged = db.transaction((tx) => query_purge_account({ db: tx }, creator.account_id));
			const waited = await until_lock_waiters_or(
				db,
				1,
				settled_flag(purged),
				'the purge neither waits nor finishes'
			);
			assert.isFalse(waited, 'the purge waits on the uncommitted create');
			assert.ok(await purged, 'the purge');
			release.resolve();
			await create;
			const after = await query_cell_get({ db }, id);
			assert.ok(after, 'the cell stands');
			assert.strictEqual(after.created_by, creator.actor_id);
		} finally {
			release.resolve();
		}
	}, 30_000);
});
