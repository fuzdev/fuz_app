/**
 * Tests for cell_member_queries.ts — the named-column projection.
 *
 * Item semantics (position collisions, moves, soft-delete JOIN filtering,
 * reverse reads) are exercised end-to-end by the RPC parity suites
 * (`../auth/cell_relations_parity.db.test.ts`, `../auth/cell_relation_reverse.db.test.ts`);
 * the const is pinned to the live schema by ./column_projections.db.test.ts.
 * This file pins the aliased JOIN read, the reverse read's tiebreak, and the
 * move's view filter.
 *
 * @module
 */

import { assert, test } from 'vitest';

import {
	CELL_MEMBER_COLUMNS,
	query_cell_member_insert,
	query_cell_member_list_for_member,
	query_cell_member_list_for_list,
	query_cell_member_move
} from '#lib/db/cell_member_queries.ts';
import { query_cell_create, query_cell_delete } from '#lib/db/cell_queries.ts';
import { CELL_CALLER_ANONYMOUS, CELL_CALLER_UNRESTRICTED } from '#lib/db/cell_access_sql.ts';

import { describe_db } from '../cell_db_fixture.ts';

describe_db('CellMemberQueries', (get_db) => {
	test('the i-aliased forward list read hydrates exactly CELL_MEMBER_COLUMNS', async () => {
		const deps = { db: get_db() };
		const parent = await query_cell_create(deps, { data: {} });
		const child = await query_cell_create(deps, { data: {} });
		await query_cell_member_insert(deps, {
			list_id: parent.id,
			position: 'a0',
			member_id: child.id
		});
		// The aliased JOIN read: an unqualified `SELECT *` here would pull the
		// joined `cell` columns onto the row too, which this key set rejects.
		const listed = await query_cell_member_list_for_list(deps, CELL_CALLER_UNRESTRICTED, parent.id);
		assert.strictEqual(listed.length, 1);
		assert.deepEqual(Object.keys(listed[0]!).sort(), [...CELL_MEMBER_COLUMNS].sort());
		assert.strictEqual(listed[0]!.member_id, child.id);
	});

	test('the reverse read breaks a created_at tie by parent, then position', async () => {
		const deps = { db: get_db() };
		const child = await query_cell_create(deps, { data: {} });
		const [low, high] = [
			await query_cell_create(deps, { data: {} }),
			await query_cell_create(deps, { data: {} })
		]
			.map((c) => c.id)
			.sort();
		// inserted against key order, then given one instant
		for (const list_id of [high!, low!]) {
			for (const position of ['a2', 'a1']) {
				await query_cell_member_insert(deps, { list_id, position, member_id: child.id });
			}
		}
		await deps.db.query(`UPDATE cell_member SET created_at = '2026-01-01T00:00:00Z'`);
		const listed = await query_cell_member_list_for_member(
			deps,
			CELL_CALLER_UNRESTRICTED,
			child.id
		);
		assert.deepEqual(
			listed.map((i) => [i.list_id, i.position]),
			[
				[low, 'a1'],
				[low, 'a2'],
				[high, 'a1'],
				[high, 'a2']
			]
		);
	});

	test('the move reaches only a slot whose child is live and viewable', async () => {
		const deps = { db: get_db() };
		const parent = await query_cell_create(deps, { data: {} });
		const child = await query_cell_create(deps, { data: {} });
		await query_cell_member_insert(deps, {
			list_id: parent.id,
			position: 'a0',
			member_id: child.id
		});
		await query_cell_member_insert(deps, {
			list_id: parent.id,
			position: 'a1',
			member_id: child.id
		});

		// a private child is no slot to an anonymous caller, even onto a taken position
		assert.isNull(await query_cell_member_move(deps, CELL_CALLER_ANONYMOUS, parent.id, 'a0', 'a2'));
		assert.isNull(await query_cell_member_move(deps, CELL_CALLER_ANONYMOUS, parent.id, 'a0', 'a1'));

		const moved = await query_cell_member_move(
			deps,
			CELL_CALLER_UNRESTRICTED,
			parent.id,
			'a0',
			'a2'
		);
		assert.deepEqual(Object.keys(moved!).sort(), [...CELL_MEMBER_COLUMNS].sort());
		assert.strictEqual(moved!.position, 'a2');

		// a tombstoned child is no slot even to the unrestricted caller
		assert.ok(await query_cell_delete(deps, child.id));
		assert.isNull(
			await query_cell_member_move(deps, CELL_CALLER_UNRESTRICTED, parent.id, 'a2', 'a3')
		);
		const listed = await deps.db.query<{ position: string }>(
			`SELECT position FROM cell_member WHERE list_id = $1 ORDER BY position`,
			[parent.id]
		);
		assert.deepEqual(
			listed.map((r) => r.position),
			['a1', 'a2']
		);
	});
});
