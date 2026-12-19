/**
 * The cell gates' one read runs prepared: `query_cell_for_viewer` and
 * `query_cell_access_for_viewer` hand the `Db` a `PreparedSql`, which the pg
 * adapter runs by name (`db/db.ts`). A mock `Db` with a `query_prepared` hook
 * records what each sends; a plain string would reach the client instead.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { Db, no_nested_transaction, type PreparedSql } from '#lib/db/db.ts';
import { query_cell_access_for_viewer, query_cell_for_viewer } from '#lib/db/cell_queries.ts';
import { create_uuid } from '#lib/primitive_schemas.ts';

test('both one-read statements run as distinct prepared statements', async () => {
	const plain: Array<string> = [];
	const prepared: Array<PreparedSql> = [];
	const db = new Db({
		client: {
			query: async <T>(text: string) => {
				plain.push(text);
				return { rows: [] as Array<T> };
			}
		},
		transaction: no_nested_transaction,
		query_prepared: async <T>(sql: PreparedSql) => {
			prepared.push(sql);
			return { rows: [] as Array<T> };
		}
	});
	const id = create_uuid();

	assert.isNull(await query_cell_for_viewer({ db }, null, id));
	assert.isNull(await query_cell_access_for_viewer({ db }, null, id));

	assert.deepStrictEqual(plain, [], 'no plain text reached the client');
	assert.strictEqual(prepared.length, 2);
	assert.notStrictEqual(prepared[0]!.name, prepared[1]!.name);
});
