/**
 * Holds `split_sql_statements` to PostgreSQL, which takes several statements in
 * one query: every shared case answers the same rows whole as split, and every
 * spine migration leaves the same schema whole, as the Rust spine runs it, as
 * split, as `run_migrations` does.
 *
 * Real `pg` only (`FUZ_TEST_POSTGRES_URL`): the in-memory drivers refuse
 * several statements in one query, which is why the runner splits.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { AUTH_MIGRATION_NS } from '#lib/auth/migrations.ts';
import { CELL_MIGRATION_NS } from '#lib/db/cell_migrations.ts';
import type { Db } from '#lib/db/db.ts';
import { FACT_MIGRATION_NS } from '#lib/db/fact_migrations.ts';
import { split_sql_statements } from '#lib/db/sql_statements.ts';
import { reset_public_schema } from '#lib/testing/db.ts';
import { query_schema_snapshot, type SchemaSnapshot } from '#lib/testing/schema_introspect.ts';

import { create_describe_postgres_only } from '../db_fixture.ts';
import { SPLIT_CASES } from './sql_statements_cases.ts';

const describe_pg = create_describe_postgres_only([]);

/** Send `sql` as one query and return each statement's rows, as PostgreSQL divides it. */
const query_whole = async (db: Db, sql: string): Promise<Array<Array<unknown>>> => {
	// node-pg answers one result for one statement and an array for several
	const result: unknown = await db.client.query(sql);
	return (Array.isArray(result) ? result : [result]).map((r: { rows: Array<unknown> }) => r.rows);
};

const run_split = async (db: Db, sql: string): Promise<Array<Array<unknown>>> => {
	const results: Array<Array<unknown>> = [];
	for (const statement of split_sql_statements(sql)) {
		results.push(await db.query(statement));
	}
	return results;
};

/** The schema after each spine migration, each run by `run` over an empty `public`. */
const snapshot_chain = async (
	db: Db,
	run: (tx: Db, sql: string) => Promise<unknown>
): Promise<Array<[name: string, schema: SchemaSnapshot]>> => {
	await reset_public_schema(db);
	return db.transaction(async (tx) => {
		const snapshots: Array<[string, SchemaSnapshot]> = [];
		for (const { namespace, migrations } of [
			AUTH_MIGRATION_NS,
			CELL_MIGRATION_NS,
			FACT_MIGRATION_NS
		]) {
			for (const { name, sql } of migrations) {
				await run(tx, sql);
				snapshots.push([`${namespace} ${name}`, await query_schema_snapshot(tx)]);
			}
		}
		return snapshots;
	});
};

describe_pg('SQL statements on PostgreSQL', (get_db) => {
	test.each(SPLIT_CASES)('$name', async ({ sql, statements }) => {
		await get_db().transaction(async (tx) => {
			const whole = await query_whole(tx, sql);
			assert.strictEqual(whole.length, statements.length);
			assert.deepStrictEqual(await run_split(tx, sql), whole);
		});
	});

	test('every spine migration leaves one schema, run whole or split', async () => {
		const db = get_db();
		const whole = await snapshot_chain(db, query_whole);
		const split = await snapshot_chain(db, run_split);
		assert.isNotEmpty(whole);
		assert.deepStrictEqual(split, whole);
	});
});
