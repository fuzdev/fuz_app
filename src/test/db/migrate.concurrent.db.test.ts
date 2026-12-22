/**
 * Concurrent migration runs over one Postgres database: the namespace's
 * advisory lock serializes them, so two boots both succeed, and a boot waits
 * on the lock the Rust spine's runner holds — a session `pg_advisory_lock` on
 * the same `bigint` key.
 *
 * Real `pg` only (`FUZ_TEST_POSTGRES_URL`): the in-memory drivers have one
 * connection and run one transaction at a time, so nothing there races.
 * The tracker's column lookup is here too, since pglet has one schema.
 *
 * @module
 */

import { assert, test } from 'vitest';

import type { Db } from '#lib/db/db.ts';
import {
	query_schema_version_has_checksum,
	run_migrations,
	type Migration
} from '#lib/db/migrate.ts';

import { create_describe_postgres_only } from '../db_fixture.ts';
import { LOCK_WAIT_DEADLINE_MS, settled_flag } from '../lock_race.ts';

const describe_pg = create_describe_postgres_only([]);

const drop_namespace = async (db: Db, namespace: string, table: string): Promise<void> => {
	await db.query(`DROP TABLE IF EXISTS ${table}`);
	await db.query('DELETE FROM schema_version WHERE namespace = $1', [namespace]);
};

/** Ungranted advisory locks on `key` — a session waiting for it. */
const advisory_waiters = async (db: Db, key: number): Promise<number> =>
	Number(
		(
			await db.query<{ n: string }>(
				`SELECT COUNT(*) AS n FROM pg_locks
				 WHERE locktype = 'advisory' AND NOT granted
				   AND classid = (($1::bigint >> 32) & 4294967295)::oid
				   AND objid = ($1::bigint & 4294967295)::oid
				   AND objsubid = 1`,
				[key]
			)
		)[0]!.n
	);

describe_pg('concurrent migration runs', (get_db) => {
	test('two runners on one namespace at once both succeed, and one applies', async () => {
		const db = get_db();
		const namespace = 'migrate_concurrent_ns';
		await drop_namespace(db, namespace, 'migrate_concurrent_t');
		// the sleep holds each chain open after its DDL, so the two overlap: unlocked,
		// both would run the CREATE TABLE and the loser fail on the catalog's index
		const migrations: Array<Migration> = [
			{
				name: 'create_concurrent',
				sql: 'CREATE TABLE migrate_concurrent_t (id INT); SELECT pg_sleep(0.3)'
			}
		];

		const results = await Promise.all([
			run_migrations(db, [{ namespace, migrations }]),
			run_migrations(db, [{ namespace, migrations }])
		]);

		assert.deepStrictEqual(
			results.flat().flatMap((r) => r.applied_names),
			['create_concurrent']
		);
		await drop_namespace(db, namespace, 'migrate_concurrent_t');
	});

	test('a boot with nothing pending rewrites no row and takes no exclusive lock', async () => {
		const db = get_db();
		const namespace = 'migrate_quiet_ns';
		await drop_namespace(db, namespace, 'migrate_quiet_t');
		const migrations: Array<Migration> = [
			{ name: 'create_quiet', sql: 'CREATE TABLE migrate_quiet_t (id INT)' }
		];
		await run_migrations(db, [{ namespace, migrations }]);
		// `xmin` is the transaction that last wrote the row, an identical rewrite included
		const row_versions = (): Promise<Array<unknown>> =>
			db.query('SELECT *, xmin::text AS xmin FROM schema_version ORDER BY namespace, sequence');
		const before = await row_versions();
		await db.transaction(async (holder) => {
			// conflicts with a writer's lock and with an `ALTER`'s, not with a reader's
			await holder.query('LOCK TABLE schema_version IN SHARE MODE');
			assert.deepStrictEqual(await run_migrations(db, [{ namespace, migrations }]), []);
		});
		assert.deepStrictEqual(await row_versions(), before);
		await drop_namespace(db, namespace, 'migrate_quiet_t');
	});

	test('two runners add the checksum column at once, after a chain holding the tracker', async () => {
		const db = get_db();
		const namespace = 'migrate_column_race_ns';
		await drop_namespace(db, namespace, 'migrate_column_race_t');
		await db.query('ALTER TABLE schema_version DROP COLUMN checksum');
		const migrations: Array<Migration> = [
			{ name: 'create_column_race', sql: 'CREATE TABLE migrate_column_race_t (id INT)' }
		];
		let runners: Promise<Array<Array<{ applied_names: Array<string> }>>> | undefined;
		await db.transaction(async (holder) => {
			// what a runner from before the column does inside its chain
			await holder.query(
				`INSERT INTO schema_version (namespace, name, sequence)
				 VALUES ($1, 'create_column_race', 0)`,
				[namespace]
			);
			runners = Promise.all([
				run_migrations(db, [{ namespace, migrations }]),
				run_migrations(db, [{ namespace, migrations }])
			]);
			const runners_done = settled_flag(runners);
			const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
			// both found the column missing and wait to add it
			for (;;) {
				const [row] = await db.query<{ n: string }>(
					`SELECT COUNT(*) AS n FROM pg_locks
					 WHERE relation = 'schema_version'::regclass
					   AND mode = 'AccessExclusiveLock' AND NOT granted`
				);
				if (Number(row!.n) === 2) break;
				assert.ok(!runners_done(), 'the runners finished while the tracker was held');
				assert.ok(Date.now() < deadline, 'the runners never both waited on the tracker');
				await new Promise((r) => setTimeout(r, 25));
			}
		});
		assert.deepStrictEqual((await runners!).flat(), [], 'the committed row was seen');
		assert.isTrue(await query_schema_version_has_checksum(db));
		await drop_namespace(db, namespace, 'migrate_column_race_t');
	});

	test("another schema's tracker doesn't stand in for this one's column", async () => {
		const db = get_db();
		const namespace = 'migrate_other_schema_ns';
		await drop_namespace(db, namespace, 'migrate_other_schema_t');
		await db.query('DROP SCHEMA IF EXISTS migrate_other CASCADE');
		await db.query('CREATE SCHEMA migrate_other');
		await db.query('CREATE TABLE migrate_other.schema_version (checksum TEXT)');
		await db.query('ALTER TABLE schema_version DROP COLUMN checksum');
		try {
			assert.isFalse(await query_schema_version_has_checksum(db));
			const migrations: Array<Migration> = [
				{ name: 'create_other_schema', sql: 'CREATE TABLE migrate_other_schema_t (id INT)' }
			];
			assert.lengthOf(await run_migrations(db, [{ namespace, migrations }]), 1);
			assert.isTrue(await query_schema_version_has_checksum(db));
		} finally {
			await db.query('DROP SCHEMA migrate_other CASCADE');
			// a failed run leaves the column off, which the next test's fixture needs
			await db.query('ALTER TABLE schema_version ADD COLUMN IF NOT EXISTS checksum TEXT');
			await drop_namespace(db, namespace, 'migrate_other_schema_t');
		}
	});

	test("a runner waits on the Rust runner's session lock on the same key", async () => {
		const db = get_db();
		const namespace = 'migrate_lock_wait_ns';
		// djb2 of the namespace, negative, so the key's sign extension is pinned too
		const key = -708_565_142;
		await drop_namespace(db, namespace, 'migrate_lock_wait_t');
		const migrations: Array<Migration> = [
			{ name: 'create_lock_wait', sql: 'CREATE TABLE migrate_lock_wait_t (id INT)' }
		];

		let runner: Promise<unknown> | undefined;
		// the holder runs on one client, as the Rust runner does: lock, wait, unlock
		await db.transaction(async (holder) => {
			await holder.query('SELECT pg_advisory_lock($1::bigint)', [key]);
			runner = run_migrations(db, [{ namespace, migrations }]);
			const runner_done = settled_flag(runner);
			try {
				const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
				while ((await advisory_waiters(db, key)) === 0) {
					assert.ok(!runner_done(), 'the runner finished while the lock was held');
					assert.ok(Date.now() < deadline, 'the runner never waited on the lock');
					await new Promise((r) => setTimeout(r, 25));
				}
				assert.ok(!runner_done());
			} finally {
				// a session lock outlives the transaction, so release it however the wait ended
				await holder.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
			}
		});

		assert.deepStrictEqual(await runner, [{ namespace, applied_names: ['create_lock_wait'] }]);
		await drop_namespace(db, namespace, 'migrate_lock_wait_t');
	});
});
