/**
 * A transaction a swallowed statement error aborted refuses to resolve on the
 * engines whose `transaction()` sends its own `COMMIT` (pglet, PGlite): that
 * `COMMIT` rolls back silently, so the adapters probe before it
 * (`assert_transaction_not_aborted`). The pg adapter reads the `COMMIT` tag
 * instead (`db_pg.db.test.ts`).
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import { is_transaction_commit_error, type DbDriverResult } from '#lib/db/db.ts';
import { create_pglet_db_driver, create_pglet_instance } from '#lib/db/db_pglet.ts';
import { create_pglite_db } from '#lib/db/db_pglite.ts';

const ENGINES: Array<[string, () => Promise<DbDriverResult>]> = [
	['pglet', async () => create_pglet_db_driver(await create_pglet_instance())],
	[
		'pglite',
		async () => {
			const { PGlite } = await import('@electric-sql/pglite');
			return create_pglite_db(new PGlite());
		}
	]
];

for (const [name, create] of ENGINES) {
	describe(`${name}: an aborted transaction`, () => {
		test('a swallowed statement error rejects, plain, and lands nothing', async () => {
			const { db, close } = await create();
			try {
				await db.query('CREATE TABLE aborted_probe (id int PRIMARY KEY)');
				const err = await assert_rejects(() =>
					db.transaction(async (tx_db) => {
						await tx_db.query('INSERT INTO aborted_probe VALUES (1)');
						// the duplicate aborts the transaction; the swallowed error hides it
						await tx_db.query('INSERT INTO aborted_probe VALUES (1)').catch(() => undefined);
						return 'done';
					})
				);
				assert.isFalse(
					is_transaction_commit_error(err),
					'a swallowed statement error: certainly not committed'
				);
				assert.include(err.message, 'transaction aborted before COMMIT');
				assert.deepStrictEqual(
					await db.query<{ n: number }>('SELECT count(*)::int AS n FROM aborted_probe'),
					[{ n: 0 }]
				);
			} finally {
				await close();
			}
		});

		test('a clean transaction still commits and returns its result', async () => {
			const { db, close } = await create();
			try {
				await db.query('CREATE TABLE aborted_probe (id int PRIMARY KEY)');
				const result = await db.transaction(async (tx_db) => {
					await tx_db.query('INSERT INTO aborted_probe VALUES (1)');
					return 'done';
				});
				assert.strictEqual(result, 'done');
				assert.deepStrictEqual(
					await db.query<{ n: number }>('SELECT count(*)::int AS n FROM aborted_probe'),
					[{ n: 1 }]
				);
			} finally {
				await close();
			}
		});

		test('a savepoint rolled back to keeps the transaction alive', async () => {
			const { db, close } = await create();
			try {
				await db.query('CREATE TABLE aborted_probe (id int PRIMARY KEY)');
				await db.transaction(async (tx_db) => {
					await tx_db.query('INSERT INTO aborted_probe VALUES (1)');
					await tx_db.query('SAVEPOINT s');
					await tx_db.query('INSERT INTO aborted_probe VALUES (1)').catch(() => undefined);
					await tx_db.query('ROLLBACK TO SAVEPOINT s');
				});
				assert.deepStrictEqual(
					await db.query<{ n: number }>('SELECT count(*)::int AS n FROM aborted_probe'),
					[{ n: 1 }]
				);
			} finally {
				await close();
			}
		});
	});
}
