/**
 * Tests for cell_queries.ts — the named-column projection.
 *
 * CRUD + list semantics are exercised end-to-end by the RPC parity suites
 * (`../auth/cell_crud_parity.db.test.ts` and siblings); the const is pinned to
 * the live schema by ./column_projections.db.test.ts. This file pins the
 * derived `grant_count` projection, the `id` tiebreak a page boundary
 * between rows on one timestamp rests on, `query_cell_id_by_path`'s
 * tombstone exclusion, and the column check holding `visibility` to its two
 * states.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	CELL_COLUMNS,
	query_cell_create,
	query_cell_delete,
	query_cell_id_by_path,
	query_cell_list_by_kind
} from '#lib/db/cell_queries.ts';

import { describe_db } from '../cell_db_fixture.ts';

describe_db('CellQueries', (get_db) => {
	test('visibility is one of two states: the column check refuses a third', async () => {
		const db = get_db();
		await db.query(
			`INSERT INTO cell (data, visibility) VALUES ('{}', 'public'), ('{}', 'private')`
		);
		await assert_rejects(
			() => db.query(`INSERT INTO cell (data, visibility) VALUES ('{}', 'unlisted')`),
			/cell_visibility_check/
		);
	});

	test('cell_row_projection hydrates CELL_COLUMNS plus the derived grant_count', async () => {
		// `CELL_COLUMNS` itself is pinned to the live table by the registry test
		// (`./column_projections.db.test.ts`); this pins the one thing that isn't a
		// column — `grant_count` — landing on every row through `cell_row_projection`.
		const deps = { db: get_db() };
		const created = await query_cell_create(deps, { data: { label: 'projection' } });
		assert.deepEqual(Object.keys(created).sort(), [...CELL_COLUMNS, 'grant_count'].sort());
		assert.strictEqual(created.grant_count, 0);
	});

	test('rows on one created_at order by id DESC, so paging walks them once each', async () => {
		const db = get_db();
		const deps = { db };
		for (let i = 0; i < 12; i++) {
			await query_cell_create(deps, { data: { n: i }, kind: 'tied' });
		}
		// every row on one timestamp, so only the tiebreak orders them
		await db.query(`UPDATE cell SET created_at = '2026-01-01T00:00:00Z' WHERE kind = 'tied'`);
		const all = await query_cell_list_by_kind(deps, 'tied');
		assert.strictEqual(all.length, 12);
		const ids = all.map((c) => c.id);
		// uuid order is the hex text's, the canonical form being lowercase
		assert.deepEqual(ids, [...ids].sort().reverse(), 'tied rows order by `id DESC`');
		const walked: Array<string> = [];
		for (let offset = 0; offset < ids.length; offset++) {
			const page = await query_cell_list_by_kind(deps, 'tied', { limit: 1, offset });
			walked.push(...page.map((c) => c.id));
		}
		assert.deepEqual(walked, ids, 'each row once, in the unbounded order');
	});

	test('query_cell_id_by_path answers the live cell at a path, never a tombstone', async () => {
		const deps = { db: get_db() };
		const created = await query_cell_create(deps, { data: {}, path: 'docs/id_by_path' });
		assert.strictEqual(await query_cell_id_by_path(deps, 'docs/id_by_path'), created.id);
		assert.strictEqual(await query_cell_id_by_path(deps, 'docs/no_such_path'), null);
		assert.ok(await query_cell_delete(deps, created.id));
		assert.strictEqual(
			await query_cell_id_by_path(deps, 'docs/id_by_path'),
			null,
			'a deleted cell answers no id'
		);
	});
});
