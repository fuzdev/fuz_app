/**
 * The relation lists' keyset pages — `cell_member_list` and `cell_field_list`,
 * forward and reverse, and `cell_grant_list`.
 *
 * Each list pages on a tagged cursor (`db/list_page.ts`): forward by its
 * natural key compared bytewise (`member_pa`, `field_na`), reverse by the
 * edge's `created_at`, its far end's id and its key (`member_ca`, `field_ca`),
 * grants by `created_at` and id (`grant_ca`). A page is filled with edges the
 * caller may view, never short because hidden ones took slots, and a hidden
 * edge doesn't hold the cursor open. `with_cells` answers each far end once.
 * Under every driver, `en_US.UTF-8` PostgreSQL included, positions and names
 * order bytewise.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	cell_member_insert_action_spec,
	cell_member_list_action_spec,
	type CellMemberPosition
} from '#lib/auth/cell_member_action_specs.ts';
import {
	cell_field_set_action_spec,
	cell_field_list_action_spec,
	type CellFieldName
} from '#lib/auth/cell_field_action_specs.ts';
import {
	cell_grant_create_action_spec,
	cell_grant_list_action_spec
} from '#lib/auth/cell_grant_action_specs.ts';
import { cell_update_action_spec } from '#lib/auth/cell_action_specs.ts';
import { ERROR_CURSOR_INVALID } from '#lib/http/error_schemas.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { TestApp } from '#lib/testing/test_app.ts';
import { create_cell_test_app, create_cell, call } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import type { RpcCallResultForSpec } from '#lib/testing/rpc_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

const insert_item = async (
	app: TestApp,
	headers: Record<string, string>,
	list_id: Uuid,
	position: string,
	member_id: Uuid
): Promise<void> => {
	const res = await call(
		app,
		cell_member_insert_action_spec,
		{ list_id, member_id, position: position as CellMemberPosition },
		headers
	);
	assert.ok(res.ok, JSON.stringify(res));
};

const set_field = async (
	app: TestApp,
	headers: Record<string, string>,
	source_id: Uuid,
	name: string,
	target_id: Uuid
): Promise<void> => {
	const res = await call(
		app,
		cell_field_set_action_spec,
		{ source_id, name: name as CellFieldName, target_id },
		headers
	);
	assert.ok(res.ok, JSON.stringify(res));
};

/** Read a forward member list to its end, a page of `limit` at a time. */
const read_items = async (
	app: TestApp,
	params: { list_id?: Uuid; member_id?: Uuid },
	limit: number,
	headers?: Record<string, string>
): Promise<{ pages: Array<Array<string>>; cursors: Array<string> }> => {
	const pages: Array<Array<string>> = [];
	const cursors: Array<string> = [];
	let cursor: string | null = null;
	for (let i = 0; i < 20; i++) {
		const res: RpcCallResultForSpec<typeof cell_member_list_action_spec> = await call(
			app,
			cell_member_list_action_spec,
			{ ...params, limit, cursor },
			headers
		);
		assert.ok(res.ok, JSON.stringify(res));
		pages.push(
			res.result.items.map((it) =>
				params.list_id !== undefined ? it.position : `${it.list_id}/${it.position}`
			)
		);
		if (res.result.next_cursor === null) return { pages, cursors };
		cursors.push(res.result.next_cursor);
		cursor = res.result.next_cursor;
	}
	throw new Error('the list never ended');
};

describe_db('cell relation list paging', (get_db) => {
	describe('cell_member_list', () => {
		test('forward pages in bytewise position order, mixed case included', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'pg_item_owner' });
			const h = owner.create_session_headers();
			const { id: parent } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			const { id: child } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			for (const position of ['a0', 'Zz', 'a', 'B', 'Z']) {
				await insert_item(app, h, parent, position, child);
			}
			const { pages, cursors } = await read_items(app, { list_id: parent }, 2);
			assert.deepStrictEqual(pages, [['B', 'Z'], ['Zz', 'a'], ['a0']]);
			assert.deepStrictEqual(cursors, ['v1.member_pa.Z', 'v1.member_pa.a']);
		});

		test('a member added between fetches: one past the cursor is read, one before it never repeats', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'pg_item_added' });
			const h = owner.create_session_headers();
			const { id: parent } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			const { id: child } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			for (const position of ['a1', 'a3', 'a5']) await insert_item(app, h, parent, position, child);
			const first = await call(app, cell_member_list_action_spec, { list_id: parent, limit: 2 });
			assert.ok(first.ok);
			assert.deepStrictEqual(
				first.result.items.map((i) => i.position),
				['a1', 'a3']
			);
			await insert_item(app, h, parent, 'a2', child);
			await insert_item(app, h, parent, 'a4', child);
			const second = await call(app, cell_member_list_action_spec, {
				list_id: parent,
				limit: 2,
				cursor: first.result.next_cursor
			});
			assert.ok(second.ok);
			assert.deepStrictEqual(
				second.result.items.map((i) => i.position),
				['a4', 'a5']
			);
			assert.strictEqual(second.result.next_cursor, null);
		});

		test('reverse pages oldest first, a tie on created_at broken by parent id then position', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'pg_item_rev' });
			const h = owner.create_session_headers();
			const { id: child } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			const parents: Array<Uuid> = [];
			for (let i = 0; i < 3; i++) {
				parents.push((await create_cell(app, { data: {}, visibility: 'public', headers: h })).id);
			}
			for (const parent of parents) {
				for (const position of ['a', 'B']) await insert_item(app, h, parent, position, child);
			}
			// one instant for every edge, so the page boundaries fall inside the tie
			await get_db().query(`UPDATE cell_member SET created_at = '2026-01-01T00:00:00Z'`);
			const expected = [...parents].sort().flatMap((p) => [`${p}/B`, `${p}/a`]);
			const { pages, cursors } = await read_items(app, { member_id: child }, 4);
			assert.deepStrictEqual(pages.flat(), expected);
			assert.strictEqual(pages.length, 2);
			assert.match(cursors[0]!, /^v1\.member_ca\.1767225600000000\.[0-9a-f-]{36}\.(B|a)$/);
			const by_one = await read_items(app, { member_id: child }, 1);
			assert.deepStrictEqual(by_one.pages.flat(), expected);
		});

		test('hidden children are neither listed, counted, nor crowding a page', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'pg_item_hidden' });
			const h = owner.create_session_headers();
			const { id: parent } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			const { id: hidden } = await create_cell(app, { data: {}, headers: h });
			const { id: shown } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			for (const position of ['a1', 'a2', 'a3'])
				await insert_item(app, h, parent, position, hidden);
			for (const position of ['b1', 'b2']) await insert_item(app, h, parent, position, shown);
			// anonymous: a full page of the visible ones, and no next page
			const page = await call(app, cell_member_list_action_spec, { list_id: parent, limit: 2 });
			assert.ok(page.ok);
			assert.deepStrictEqual(
				page.result.items.map((i) => i.position),
				['b1', 'b2']
			);
			assert.strictEqual(page.result.next_cursor, null);
			const { pages } = await read_items(app, { list_id: parent }, 1);
			assert.deepStrictEqual(pages, [['b1'], ['b2']]);
			// the owner sees all five
			const all = await read_items(app, { list_id: parent }, 2, h);
			assert.deepStrictEqual(all.pages.flat(), ['a1', 'a2', 'a3', 'b1', 'b2']);
		});

		test('hidden parents are neither listed, counted, nor crowding a reverse page', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'pg_item_hidden_rev' });
			const h = owner.create_session_headers();
			const { id: child } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			for (let i = 0; i < 3; i++) {
				const { id } = await create_cell(app, { data: {}, headers: h });
				await insert_item(app, h, id, 'a0', child);
			}
			const { id: shown } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			await insert_item(app, h, shown, 'a0', child);
			const page = await call(app, cell_member_list_action_spec, { member_id: child, limit: 1 });
			assert.ok(page.ok);
			assert.deepStrictEqual(
				page.result.items.map((i) => i.list_id),
				[shown]
			);
			assert.strictEqual(page.result.next_cursor, null);
		});

		test('with_cells answers each far end once, as the caller may see it', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'pg_item_cells' });
			const reader = await app.create_account({ username: 'pg_item_cells_reader' });
			const h = owner.create_session_headers();
			const { id: parent } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			const { id: twice } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			const { id: once } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			const { id: hidden } = await create_cell(app, { data: {}, headers: h });
			// an edit, so `updated_by` is set and the reader's null is the level's
			assert.ok(
				(await call(app, cell_update_action_spec, { cell_id: twice, data: { n: 1 } }, h)).ok
			);
			for (const [position, child] of [
				['a1', twice],
				['a2', hidden],
				['a3', once],
				['a4', twice]
			] as const) {
				await insert_item(app, h, parent, position, child);
			}
			const res: RpcCallResultForSpec<typeof cell_member_list_action_spec> = await call(
				app,
				cell_member_list_action_spec,
				{ list_id: parent, with_cells: true },
				reader.create_session_headers()
			);
			assert.ok(res.ok, JSON.stringify(res));
			assert.deepStrictEqual(
				res.result.items.map((i) => i.member_id),
				[twice, once, twice]
			);
			const cells = res.result.cells;
			assert.ok(cells);
			assert.deepStrictEqual(
				cells.map((c) => c.id),
				[twice, once]
			);
			assert.strictEqual(cells[0]!.updated_by, null, 'below edit, no editor');
			assert.strictEqual(cells[0]!.grant_count, null, 'below manage, no grant count');
			// the owner sees the hidden child, and its levels' fields
			const own = await call(
				app,
				cell_member_list_action_spec,
				{ list_id: parent, with_cells: true },
				h
			);
			assert.ok(own.ok);
			assert.deepStrictEqual(
				own.result.cells?.map((c) => c.id),
				[twice, hidden, once]
			);
			assert.strictEqual(own.result.cells?.[0]!.updated_by, owner.actor.id);
			assert.strictEqual(own.result.cells?.[0]!.grant_count, 0);
			// reverse: the parent, once
			const rev = await call(app, cell_member_list_action_spec, {
				member_id: twice,
				with_cells: true
			});
			assert.ok(rev.ok);
			assert.deepStrictEqual(
				rev.result.cells?.map((c) => c.id),
				[parent]
			);
			// no `cells` unless asked
			const plain = await call(app, cell_member_list_action_spec, { list_id: parent });
			assert.ok(plain.ok);
			assert.ok(!('cells' in plain.result));
		});

		test('a cursor of the other direction is refused', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'pg_item_dir' });
			const h = owner.create_session_headers();
			const { id: parent } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			const res: RpcCallResultForSpec<typeof cell_member_list_action_spec> = await call(
				app,
				cell_member_list_action_spec,
				{
					member_id: parent,
					cursor: 'v1.member_pa.a0'
				}
			);
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(error_reason(res), ERROR_CURSOR_INVALID);
		});
	});

	describe('cell_field_list', () => {
		test('forward pages in bytewise name order, underscores included', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'pg_field_owner' });
			const h = owner.create_session_headers();
			const { id: source } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			const { id: target } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			for (const name of ['b', 'aa', 'a_b', 'a', 'a9']) {
				await set_field(app, h, source, name, target);
			}
			const names: Array<string> = [];
			const cursors: Array<string> = [];
			let cursor: string | null = null;
			do {
				const res: RpcCallResultForSpec<typeof cell_field_list_action_spec> = await call(
					app,
					cell_field_list_action_spec,
					{
						source_id: source,
						limit: 2,
						cursor
					}
				);
				assert.ok(res.ok, JSON.stringify(res));
				names.push(...res.result.items.map((f) => f.name));
				cursor = res.result.next_cursor;
				if (cursor !== null) cursors.push(cursor);
			} while (cursor !== null);
			assert.deepStrictEqual(names, ['a', 'a9', 'a_b', 'aa', 'b']);
			assert.deepStrictEqual(cursors, ['v1.field_na.a9', 'v1.field_na.aa']);
		});

		test('reverse pages oldest first through a created_at tie; hidden sources hold no slot', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'pg_field_rev' });
			const h = owner.create_session_headers();
			const { id: target } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
			const shown: Array<Uuid> = [];
			for (let i = 0; i < 3; i++) {
				const { id } = await create_cell(app, { data: {}, visibility: 'public', headers: h });
				shown.push(id);
				await set_field(app, h, id, 'link', target);
				await set_field(app, h, id, 'cover', target);
			}
			for (let i = 0; i < 3; i++) {
				const { id } = await create_cell(app, { data: {}, headers: h });
				await set_field(app, h, id, 'link', target);
			}
			await get_db().query(`UPDATE cell_field SET created_at = '2026-01-01T00:00:00Z'`);
			const expected = [...shown].sort().flatMap((s) => [`${s}/cover`, `${s}/link`]);
			const got: Array<string> = [];
			let cursor: string | null = null;
			let pages = 0;
			do {
				const res: RpcCallResultForSpec<typeof cell_field_list_action_spec> = await call(
					app,
					cell_field_list_action_spec,
					{
						target_id: target,
						limit: 3,
						cursor,
						with_cells: true
					}
				);
				assert.ok(res.ok, JSON.stringify(res));
				assert.strictEqual(res.result.items.length, 3, 'a full page of visible edges');
				got.push(...res.result.items.map((f) => `${f.source_id}/${f.name}`));
				// each source once, in the order its fields first name it
				assert.deepStrictEqual(
					res.result.cells?.map((c) => c.id),
					[...new Set(res.result.items.map((f) => f.source_id))]
				);
				cursor = res.result.next_cursor;
				pages++;
			} while (cursor !== null);
			assert.deepStrictEqual(got, expected);
			assert.strictEqual(pages, 2);
		});
	});

	describe('cell_grant_list', () => {
		test('pages a cell with many grants oldest first; a re-grant keeps its place', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'pg_grant_owner' });
			const h = owner.create_session_headers();
			const { id: cell } = await create_cell(app, { data: {}, headers: h });
			const grantees: Array<Uuid> = [];
			for (let i = 0; i < 5; i++) {
				const grantee = await app.create_account({ username: `pg_grantee_${i}` });
				grantees.push(grantee.actor.id);
				const res = await call(
					app,
					cell_grant_create_action_spec,
					{
						cell_id: cell,
						level: 'viewer',
						principal: { kind: 'actor', actor_id: grantee.actor.id }
					},
					h
				);
				assert.ok(res.ok, JSON.stringify(res));
			}
			// one instant for the first three, so a page boundary falls in the tie
			await get_db().query(
				`UPDATE cell_grant SET created_at = '2026-01-01T00:00:00Z' WHERE actor_id = ANY($1::uuid[])`,
				[grantees.slice(0, 3)]
			);
			// re-granting the first, at another level, updates its row in place
			const regrant = await call(
				app,
				cell_grant_create_action_spec,
				{ cell_id: cell, level: 'editor', principal: { kind: 'actor', actor_id: grantees[0]! } },
				h
			);
			assert.ok(regrant.ok);
			const read = async (): Promise<{
				actors: Array<Uuid | null>;
				ids: Array<Uuid>;
				pages: number;
			}> => {
				const actors: Array<Uuid | null> = [];
				const ids: Array<Uuid> = [];
				let cursor: string | null = null;
				let pages = 0;
				do {
					const res: RpcCallResultForSpec<typeof cell_grant_list_action_spec> = await call(
						app,
						cell_grant_list_action_spec,
						{ cell_id: cell, limit: 2, cursor },
						h
					);
					assert.ok(res.ok, JSON.stringify(res));
					actors.push(...res.result.items.map((g) => g.actor_id));
					ids.push(...res.result.items.map((g) => g.id));
					cursor = res.result.next_cursor;
					if (cursor !== null) assert.match(cursor, /^v1\.grant_ca\./);
					pages++;
				} while (cursor !== null);
				return { actors, ids, pages };
			};
			const { actors, ids, pages } = await read();
			assert.strictEqual(pages, 3);
			assert.strictEqual(actors.length, 5);
			assert.deepStrictEqual(new Set(actors), new Set(grantees));
			// the tied three first, by grant id, then the two after
			assert.deepStrictEqual(actors.slice(3), grantees.slice(3));
			assert.deepStrictEqual(new Set(actors.slice(0, 3)), new Set(grantees.slice(0, 3)));
			// ascending grant id inside the tie: a uuid compares as its lowercase hex
			assert.deepStrictEqual(ids.slice(0, 3), [...ids.slice(0, 3)].sort());
			// a grant added between fetches lands after the cursor, never repeating one
			const first = await call(app, cell_grant_list_action_spec, { cell_id: cell, limit: 4 }, h);
			assert.ok(first.ok);
			const late = await app.create_account({ username: 'pg_grantee_late' });
			assert.ok(
				(
					await call(
						app,
						cell_grant_create_action_spec,
						{
							cell_id: cell,
							level: 'viewer',
							principal: { kind: 'actor', actor_id: late.actor.id }
						},
						h
					)
				).ok
			);
			const rest = await call(
				app,
				cell_grant_list_action_spec,
				{ cell_id: cell, limit: 4, cursor: first.result.next_cursor },
				h
			);
			assert.ok(rest.ok);
			assert.deepStrictEqual(
				rest.result.items.map((g) => g.actor_id),
				[grantees[4]!, late.actor.id]
			);
		});
	});
});
