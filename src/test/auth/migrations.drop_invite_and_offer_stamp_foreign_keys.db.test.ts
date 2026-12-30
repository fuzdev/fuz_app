/**
 * The `drop_invite_and_offer_stamp_foreign_keys` migration, run alone over a
 * database migrated to the entry before it, holding a claimed invite and an
 * accepted offer: it drops exactly three foreign keys and writes no row, and
 * each column then keeps an id that names nobody.
 *
 * @module
 */

import { describe, assert, test, beforeAll, beforeEach, afterAll } from 'vitest';

import type { Db } from '#lib/db/db.ts';
import { create_spine_migration_namespace, run_migrations } from '#lib/db/migrate.ts';
import { create_default_db_factory, reset_public_schema } from '#lib/testing/db.ts';
import { AUTH_MIGRATION_NS } from '#lib/auth/migrations.ts';
import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';

const factory = create_default_db_factory(async () => {});
let db: Db;

beforeAll(async () => {
	db = await factory.create();
});

afterAll(async () => {
	await factory.close(db);
});

beforeEach(async () => {
	await reset_public_schema(db);
});

const MIGRATION_NAME = 'drop_invite_and_offer_stamp_foreign_keys';

const migration_index = (): number => {
	const index = AUTH_MIGRATION_NS.migrations.findIndex((m) => m.name === MIGRATION_NAME);
	assert.ok(index > 0, 'the migration is in the released chain');
	return index;
};

/** The chain's first `length` entries. */
const prefix_namespace = (length: number) =>
	create_spine_migration_namespace(
		AUTH_MIGRATION_NS.namespace,
		AUTH_MIGRATION_NS.migrations.slice(0, length)
	);

/** Every foreign key in the schema, as `table.column → references`, sorted. */
const foreign_keys = async (): Promise<Array<string>> => {
	const rows = await db.query<{
		table_name: string;
		column_name: string;
		foreign_table_name: string;
	}>(
		`SELECT tc.table_name, kcu.column_name, ccu.table_name AS foreign_table_name
		   FROM information_schema.table_constraints tc
		   JOIN information_schema.key_column_usage kcu
		     ON tc.constraint_name = kcu.constraint_name
		    AND tc.table_schema = kcu.table_schema
		    AND tc.table_name = kcu.table_name
		   JOIN information_schema.constraint_column_usage ccu
		     ON ccu.constraint_name = tc.constraint_name
		    AND ccu.constraint_schema = tc.constraint_schema
		  WHERE tc.constraint_type = 'FOREIGN KEY'
		    AND tc.table_schema = 'public'
		  ORDER BY tc.table_name, kcu.column_name`
	);
	return rows.map((r) => `${r.table_name}.${r.column_name} → ${r.foreign_table_name}`);
};

const DROPPED = [
	'invite.claimed_by → account',
	'invite.created_by → actor',
	'role_grant_offer.resulting_role_grant_id → role_grant'
];

describe(MIGRATION_NAME, () => {
	test('drops only its three foreign keys, keeping their values past a purge and a grant delete', async () => {
		await run_migrations(db, [prefix_namespace(migration_index())]);
		const [issuer, claimer, grantor, recipient] = await Promise.all(
			['stamp_issuer', 'stamp_claimer', 'stamp_grantor', 'stamp_recipient'].map((username) =>
				query_create_account_with_actor({ db }, { username, password_hash: 'x' })
			)
		);
		const stamps = async () => ({
			invite: await db.query(
				'SELECT created_by, claimed_by, claimed_at IS NOT NULL AS claimed FROM invite'
			),
			offer: await db.query(
				'SELECT resulting_role_grant_id, accepted_at IS NOT NULL AS accepted FROM role_grant_offer'
			)
		});
		await db.query(
			`INSERT INTO invite (username, created_by, claimed_by, claimed_at)
			 VALUES ('stamp_invitee', $1, $2, NOW())`,
			[issuer!.actor.id, claimer!.account.id]
		);
		const grant = (
			await db.query<{ id: string }>(
				`INSERT INTO role_grant (actor_id, role, granted_by) VALUES ($1, 'stamp_role', $2)
				 RETURNING id`,
				[recipient!.actor.id, grantor!.actor.id]
			)
		)[0]!.id;
		await db.query(
			`INSERT INTO role_grant_offer
			   (from_actor_id, to_account_id, role, expires_at, accepted_at, resulting_role_grant_id)
			 VALUES ($1, $2, 'stamp_role', NOW() + INTERVAL '1 day', NOW(), $3)`,
			[grantor!.actor.id, recipient!.account.id, grant]
		);
		const written = {
			invite: [{ created_by: issuer!.actor.id, claimed_by: claimer!.account.id, claimed: true }],
			offer: [{ resulting_role_grant_id: grant, accepted: true }]
		};
		const before = await foreign_keys();
		for (const key of DROPPED) {
			assert.include(before, key, `${key} before the migration`);
		}

		// the entry alone, since a later one may drop more
		const results = await run_migrations(db, [prefix_namespace(migration_index() + 1)]);
		assert.deepStrictEqual(results[0]!.applied_names, [MIGRATION_NAME]);
		assert.deepStrictEqual(
			await foreign_keys(),
			before.filter((key) => !DROPPED.includes(key)),
			'only the three foreign keys are dropped'
		);
		assert.deepStrictEqual(await stamps(), written, 'the migration writes no row');

		await db.query(`DELETE FROM account WHERE username IN ('stamp_issuer', 'stamp_claimer')`);
		await db.query('DELETE FROM role_grant WHERE id = $1', [grant]);
		assert.deepStrictEqual(await stamps(), written, 'each id stays as written');
	});
});
