/**
 * Tests for cell_queries.ts — the named-column projection.
 *
 * CRUD + list semantics are exercised end-to-end by the RPC parity suites
 * (`../auth/cell_crud_parity.db.test.ts` and siblings); the const is pinned to
 * the live schema by ./column_projections.db.test.ts. This file pins the
 * derived `grant_count` projection, the `id` tiebreak a page boundary
 * between rows on one timestamp rests on, `query_cell_id_by_path`'s
 * tombstone exclusion, the column check holding `visibility` to its two
 * states, the insert under a given id, and which stamps a direct write moves (the verbs' are
 * ../auth/cell_actions.revision.db.test.ts).
 *
 * @module
 */

import { assert, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	CELL_COLUMNS,
	query_cell_create,
	query_cell_create_with_id,
	query_cell_delete,
	query_cell_get,
	query_cell_id_by_path,
	query_cell_find_by_kind,
	query_cell_bump_revision,
	query_cell_update,
	type CellCreateQueryInput,
	type CellUpdatePatch
} from '#lib/db/cell_queries.ts';
import { is_pg_unique_violation } from '#lib/db/pg_error.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';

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
		const all = await query_cell_find_by_kind(deps, 'tied');
		assert.strictEqual(all.length, 12);
		const ids = all.map((c) => c.id);
		// uuid order is the hex text's, the canonical form being lowercase
		assert.deepEqual(ids, [...ids].sort().reverse(), 'tied rows order by `id DESC`');
		const walked: Array<string> = [];
		for (let offset = 0; offset < ids.length; offset++) {
			const page = await query_cell_find_by_kind(deps, 'tied', { limit: 1, offset });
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

	test('query_cell_create_with_id writes the row query_cell_create does under its id, and null for a taken one', async () => {
		const deps = { db: get_db() };
		const { actor } = await create_test_account_with_actor(deps.db, { username: 'with_id' });
		const id = '424fb17c-005e-8e92-a431-ffca38ac081c' as Uuid;
		const parent = await query_cell_create(deps, { data: {} });
		const input: CellCreateQueryInput = {
			data: { label: 'given', cover: `blake3:${'e'.repeat(64)}` },
			kind: 'note',
			visibility: 'public',
			path: 'docs/with_id',
			parent_id: parent.id,
			root_id: parent.id,
			created_by: actor.id
		};
		const created = await query_cell_create_with_id(deps, id, input);
		assert.ok(created);
		assert.strictEqual(created.id, id);
		const { id: _, created_at: __, ...rest } = created;
		const twin = await query_cell_create(deps, { ...input, path: 'docs/with_id_twin' });
		const { id: _id, created_at: _created_at, ...twin_rest } = twin;
		assert.deepEqual(rest, { ...twin_rest, path: 'docs/with_id' });

		// taken, live and then deleted: nothing written, whatever the input
		for (const deleted of [false, true]) {
			if (deleted) assert.ok(await query_cell_delete(deps, id));
			const stored = await query_cell_get(deps, id, { include_deleted: true });
			assert.strictEqual(await query_cell_create_with_id(deps, id, { data: { label: 'b' } }), null);
			assert.deepEqual(await query_cell_get(deps, id, { include_deleted: true }), stored);
		}

		// a taken `path` still throws: the clause covers the id alone
		const err = await assert_rejects(() =>
			query_cell_create_with_id(deps, '01fb9559-096b-8c9b-9aa6-fc109d5d8f76' as Uuid, {
				data: {},
				path: 'docs/with_id_twin'
			})
		);
		assert.ok(is_pg_unique_violation(err));
	});

	// no foreign key holds the stamp, so the writers need no actor row
	const WRITER = '0a000000-0000-4000-8000-00000000000a' as Uuid;
	const LAST_WRITER = '0b000000-0000-4000-8000-00000000000b' as Uuid;
	const LONG_AGO = '2001-01-01T00:00:00Z';

	/** A cell last written long ago by `LAST_WRITER`, at revision `0`. */
	const create_written = async (): Promise<Uuid> => {
		const db = get_db();
		const { id } = await query_cell_create({ db }, { data: { v: 1 }, visibility: 'private' });
		await db.query(`UPDATE cell SET updated_at = $2, updated_by = $3 WHERE id = $1`, [
			id,
			LONG_AGO,
			LAST_WRITER
		]);
		return id;
	};

	/** The three stamps of a cell from `create_written`, a deleted one too. */
	const stamps = async (id: Uuid) =>
		(await get_db().query_one<{ revision: number; moved: boolean; updated_by: Uuid | null }>(
			`SELECT revision, updated_at >= created_at AS moved, updated_by FROM cell WHERE id = $1`,
			[id]
		))!;

	test('query_cell_update moves revision and updated_at on data or path alone, and updated_by when given', async () => {
		const deps = { db: get_db() };
		const cases: Array<[what: string, patch: CellUpdatePatch, moves: boolean, by: Uuid | null]> = [
			['data', { data: { v: 2 } }, true, LAST_WRITER],
			['the same data', { data: { v: 1 } }, true, LAST_WRITER],
			['data, by a writer', { data: { v: 2 }, updated_by: WRITER }, true, WRITER],
			['data, by nobody', { data: { v: 2 }, updated_by: null }, true, null],
			['a path', { path: 'stamps/path', updated_by: WRITER }, true, WRITER],
			['a path cleared', { path: null, updated_by: WRITER }, true, WRITER],
			['data and visibility', { data: { v: 2 }, visibility: 'public' }, true, LAST_WRITER],
			['nothing', {}, false, LAST_WRITER],
			['visibility', { visibility: 'public' }, false, LAST_WRITER],
			['updated_by alone', { updated_by: WRITER }, false, WRITER],
			['updated_by alone, cleared', { updated_by: null }, false, null]
		];
		for (const [what, patch, moves, by] of cases) {
			const id = await create_written();
			assert.ok(await query_cell_update(deps, id, patch), what);
			assert.deepEqual(
				await stamps(id),
				{ revision: moves ? 1 : 0, moved: moves, updated_by: by },
				what
			);
		}
	});

	test('query_cell_bump_revision moves all three stamps, and none on a deleted cell', async () => {
		const deps = { db: get_db() };
		const id = await create_written();
		const row = await query_cell_bump_revision(deps, id, WRITER);
		assert.strictEqual(row?.revision, 1);
		assert.deepEqual(await stamps(id), { revision: 1, moved: true, updated_by: WRITER });
		assert.ok(await query_cell_delete(deps, id));
		assert.strictEqual(await query_cell_bump_revision(deps, id, LAST_WRITER), null);
		assert.deepEqual(await stamps(id), { revision: 1, moved: true, updated_by: WRITER });
	});

	test('query_cell_delete sets deleted_at and leaves the last edit', async () => {
		const deps = { db: get_db() };
		const id = await create_written();
		assert.ok(await query_cell_delete(deps, id));
		assert.deepEqual(await stamps(id), { revision: 0, moved: false, updated_by: LAST_WRITER });
		assert.isNotNull((await query_cell_get(deps, id, { include_deleted: true }))?.deleted_at);
		assert.isFalse(await query_cell_delete(deps, id), 'already deleted');
	});
});
