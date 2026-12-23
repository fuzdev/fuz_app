/**
 * Focused `cell_list` coverage — exercises every filter so the SQL-side
 * visibility predicate + positional-parameter layout are validated end to
 * end (this is what guards the no-hub parameter renumbering in
 * `query_cell_list`):
 *
 * - `kind`, `visibility`, `created_by`, `path_prefix`, `ids`, `ref`,
 *   `parent_id`.
 * - keyset paging in each `order_by` / `order_direction`: a page boundary
 *   between equal timestamps, a row added between fetches, a cursor of
 *   another order or another verb refused.
 * - an `ids` batch at its cap, unpaged, and refusing a page field beside it.
 * - `updated_by` null below edit and `grant_count` below manage.
 * - `shared_with: 'me'` (grant-admitted, owner-excluded, `cell_grants`
 *   enrichment) and its null-auth guard.
 * - the `created_by` and `shared_with` guards for a caller with no acting
 *   actor, unauthenticated or account-grain; anonymous sees public-only.
 *
 * Also covers no-hub global `path` uniqueness.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	CELL_LIST_LIMIT_DEFAULT,
	CELL_LIST_LIMIT_MAX,
	cell_create_action_spec,
	cell_delete_action_spec,
	cell_get_action_spec,
	cell_list_action_spec,
	cell_update_action_spec,
	ERROR_CELL_LIST_CREATED_BY_REQUIRES_AUTH,
	ERROR_CELL_LIST_IDS_UNPAGED,
	ERROR_CELL_LIST_SHARED_WITH_REQUIRES_AUTH,
	ERROR_CELL_PATH_TAKEN,
	type CellCreateInput,
	type CellListInput
} from '#lib/auth/cell_action_specs.ts';
import { type CellPath } from '#lib/auth/cell_json_schema.ts';
import { ERROR_CURSOR_INVALID } from '#lib/http/error_schemas.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';
import type { TestApp } from '#lib/testing/test_app.ts';
import { cell_grant_create_action_spec } from '#lib/auth/cell_grant_action_specs.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { query_put_fact_holder } from '#lib/db/fact_holder_queries.ts';
import type { FactHash } from '@fuzdev/fuz_util/hash_schemas.ts';
import { create_cell_test_app, create_cell, call } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

const FACT_HASH = `blake3:${'a'.repeat(64)}` as FactHash;

describe_db('cell_actions cell_list', (get_db) => {
	describe('scalar filters', () => {
		test('kind narrows to the matching kind', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_kind' });
			const h = owner.create_session_headers();
			await create_cell(app, { kind: 'apple', data: {}, headers: h });
			await create_cell(app, { kind: 'apple', data: {}, headers: h });
			await create_cell(app, { kind: 'banana', data: {}, headers: h });

			const res = await call(app, cell_list_action_spec, { kind: 'apple' }, h);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.items.length, 2);
			assert.ok(res.result.items.every((c) => c.kind === 'apple'));
		});

		test('visibility filter narrows owner results to public', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_vis' });
			const h = owner.create_session_headers();
			await create_cell(app, { kind: 'note', data: {}, visibility: 'public', headers: h });
			await create_cell(app, { kind: 'note', data: {}, headers: h }); // private

			const res = await call(app, cell_list_action_spec, { visibility: 'public' }, h);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.items.length, 1);
			assert.strictEqual(res.result.items[0]!.visibility, 'public');
		});

		test('created_by filter (admin viewer) narrows to the creator', async () => {
			const app = await create_cell_test_app(get_db);
			const owner1 = await app.create_account({ username: 'l_cb1' });
			const owner2 = await app.create_account({ username: 'l_cb2' });
			const admin = await app.create_account({ username: 'l_cb_admin', roles: [ROLE_ADMIN] });
			await create_cell(app, { kind: 'note', data: {}, headers: owner1.create_session_headers() });
			await create_cell(app, { kind: 'note', data: {}, headers: owner2.create_session_headers() });

			const res = await call(
				app,
				cell_list_action_spec,
				{ created_by: owner1.actor.id },
				admin.create_session_headers()
			);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.items.length, 1);
			assert.strictEqual(res.result.items[0]!.created_by, owner1.actor.id);
		});

		test('path_prefix matches a path subtree (admin-authored paths)', async () => {
			const app = await create_cell_test_app(get_db);
			const admin = await app.create_account({ username: 'l_pp_admin', roles: [ROLE_ADMIN] });
			const h = admin.create_session_headers();
			await create_cell(app, { kind: 'note', data: {}, path: '/a/1' as CellPath, headers: h });
			await create_cell(app, { kind: 'note', data: {}, path: '/a/2' as CellPath, headers: h });
			await create_cell(app, { kind: 'note', data: {}, path: '/b/1' as CellPath, headers: h });

			const res = await call(app, cell_list_action_spec, { path_prefix: '/a' as CellPath }, h);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.items.length, 2);
			assert.ok(res.result.items.every((c) => c.path?.startsWith('/a')));
		});

		test('ids batch-fetches the requested cells', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_ids' });
			const h = owner.create_session_headers();
			const { id: a } = await create_cell(app, { kind: 'note', data: {}, headers: h });
			const { id: b } = await create_cell(app, { kind: 'note', data: {}, headers: h });
			await create_cell(app, { kind: 'note', data: {}, headers: h }); // not requested

			const res = await call(app, cell_list_action_spec, { ids: [a, b] }, h);
			assert.ok(res.ok, JSON.stringify(res));
			assert.deepStrictEqual(new Set(res.result.items.map((c) => c.id)), new Set([a, b]));
		});

		test('ref matches cells whose data references a fact hash', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_ref' });
			const h = owner.create_session_headers();
			// the owner holds the fact (`FACT_HASH` names no real bytes, so the row
			// is seeded directly) — a non-admin cell may reference only a held fact
			await get_db().query(`INSERT INTO fact (hash, bytes, size) VALUES ($1, ''::bytea, 0)`, [
				FACT_HASH
			]);
			await query_put_fact_holder({ db: get_db() }, owner.actor.id, FACT_HASH);
			const { id } = await create_cell(app, {
				kind: 'note',
				data: { cover: FACT_HASH },
				headers: h
			});
			await create_cell(app, { kind: 'note', data: {}, headers: h }); // no ref

			const res = await call(app, cell_list_action_spec, { ref: FACT_HASH }, h);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.items.length, 1);
			assert.strictEqual(res.result.items[0]!.id, id);
		});
	});

	describe('ordering + paging', () => {
		/** Every page of `params` from the first, following `next_cursor`. */
		const all_pages = async (
			app: TestApp,
			params: CellListInput,
			headers: Record<string, string>
		): Promise<Array<Array<string>>> => {
			const list = (p: CellListInput) => call(app, cell_list_action_spec, p, headers);
			const pages: Array<Array<string>> = [];
			let cursor: string | null = null;
			do {
				const res: Awaited<ReturnType<typeof list>> = await list({ ...params, cursor });
				assert.ok(res.ok, JSON.stringify(res));
				pages.push(res.result.items.map((c) => c.id));
				cursor = res.result.next_cursor;
				assert.ok(pages.length <= 50, 'paging never ends');
			} while (cursor !== null);
			return pages;
		};

		test('each order pages by cursor to the end, the last page with no cursor', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_order' });
			const h = owner.create_session_headers();
			const ids: Array<string> = [];
			for (let i = 0; i < 5; i++) {
				ids.push(
					(await create_cell(app, { kind: 'note', data: { label: `${i}` }, headers: h })).id
				);
			}
			const desc = [...ids].reverse();
			for (const [order, expected] of [
				[{}, desc],
				[{ order_by: 'created_at', order_direction: 'asc' }, ids],
				[{ order_by: 'updated_at' }, desc],
				[{ order_by: 'updated_at', order_direction: 'asc' }, ids]
			] as const) {
				const pages = await all_pages(app, { kind: 'note', limit: 2, ...order }, h);
				assert.deepStrictEqual(
					pages,
					[expected.slice(0, 2), expected.slice(2, 4), expected.slice(4)],
					JSON.stringify(order)
				);
			}
		});

		test('a page boundary between equal timestamps neither repeats nor skips a row', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_equal_at' });
			const h = owner.create_session_headers();
			const ids: Array<string> = [];
			for (let i = 0; i < 5; i++) {
				ids.push((await create_cell(app, { kind: 'tie', data: {}, headers: h })).id);
			}
			// every row at one instant, so the id alone orders them, and an edit
			// at that same instant on two of them, so `updated_at` ties too
			await get_db().query(
				`UPDATE cell SET created_at = '2026-01-01T00:00:00.123456Z' WHERE id = ANY($1::uuid[])`,
				[ids]
			);
			await get_db().query(
				`UPDATE cell SET updated_at = '2026-01-01T00:00:00.123456Z' WHERE id = ANY($1::uuid[])`,
				[ids.slice(0, 2)]
			);
			const by_id_desc = [...ids].sort().reverse();
			for (const [order, expected] of [
				[{}, by_id_desc],
				[{ order_direction: 'asc' }, [...by_id_desc].reverse()],
				[{ order_by: 'updated_at' }, by_id_desc],
				[{ order_by: 'updated_at', order_direction: 'asc' }, [...by_id_desc].reverse()]
			] as const) {
				for (const limit of [1, 2, 3]) {
					const pages = await all_pages(app, { kind: 'tie', limit, ...order }, h);
					assert.deepStrictEqual(pages.flat(), expected, `${JSON.stringify(order)} limit ${limit}`);
				}
			}
		});

		test('a row added between two fetches shifts no page', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_added' });
			const h = owner.create_session_headers();
			const ids: Array<Uuid> = [];
			for (let i = 0; i < 4; i++) {
				ids.push((await create_cell(app, { kind: 'note', data: {}, headers: h })).id);
			}
			const desc = [...ids].reverse();
			const first = await call(app, cell_list_action_spec, { kind: 'note', limit: 2 }, h);
			assert.ok(first.ok, JSON.stringify(first));
			assert.deepStrictEqual(
				first.result.items.map((c) => c.id),
				desc.slice(0, 2)
			);
			const { id: added } = await create_cell(app, { kind: 'note', data: {}, headers: h });
			const second = await call(
				app,
				cell_list_action_spec,
				{ kind: 'note', limit: 2, cursor: first.result.next_cursor },
				h
			);
			assert.ok(second.ok, JSON.stringify(second));
			assert.deepStrictEqual(
				second.result.items.map((c) => c.id),
				desc.slice(2),
				'an offset would repeat a row here'
			);
			assert.ok(!second.result.items.some((c) => c.id === added));
			// a `cell_update` moves a cell to the front of `updated_at`; one with
			// no `updated_at` sorts by its creation
			const edited = await call(
				app,
				cell_update_action_spec,
				{ cell_id: ids[0]!, data: { label: 'edited' } },
				h
			);
			assert.ok(edited.ok, JSON.stringify(edited));
			const by_edit = await call(app, cell_list_action_spec, { order_by: 'updated_at' }, h);
			assert.ok(by_edit.ok, JSON.stringify(by_edit));
			assert.deepStrictEqual(
				by_edit.result.items.map((c) => c.id),
				[ids[0], added, ...desc.slice(0, 3)]
			);
		});

		test('a cursor of another order or another verb is cursor_invalid', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_cursor' });
			const h = owner.create_session_headers();
			for (let i = 0; i < 3; i++) await create_cell(app, { kind: 'note', data: {}, headers: h });
			const first = await call(app, cell_list_action_spec, { limit: 1 }, h);
			assert.ok(first.ok, JSON.stringify(first));
			const cursor = first.result.next_cursor!;
			assert.match(cursor, /^v1\.cell_cd\./);
			for (const order of [
				{ order_direction: 'asc' },
				{ order_by: 'updated_at' },
				{ order_by: 'updated_at', order_direction: 'asc' }
			] as const) {
				const res = await call(app, cell_list_action_spec, { cursor, ...order }, h);
				assert.ok(!res.ok, JSON.stringify(order));
				assert.strictEqual(res.status, 400);
				assert.strictEqual(error_reason(res), ERROR_CURSOR_INVALID);
			}
			// another list's cursor (`invite_list`'s, `admin_session_list`'s), an
			// untagged one, one naming an order with no list
			const [, , micros, id] = cursor.split('.');
			for (const foreign of [
				`v1.${micros}.${id}`,
				`v1.cd.${micros}.${id}`,
				`v1.invite_cd.${micros}.${id}`,
				`v1.session_cd.${micros}.${'ab'.repeat(32)}`,
				7
			]) {
				const res = await call(
					app,
					cell_list_action_spec,
					{ cursor: foreign as unknown as string },
					h
				);
				assert.ok(!res.ok, String(foreign));
				assert.strictEqual(res.status, 400);
				assert.strictEqual(error_reason(res), ERROR_CURSOR_INVALID);
			}
		});
	});

	describe('ids batch', () => {
		test('a batch at its cap answers every live, viewable id with no cursor', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_ids_cap' });
			const stranger = await app.create_account({ username: 'l_ids_cap_stranger' });
			const h = owner.create_session_headers();
			const named: Array<Uuid> = [];
			for (let i = 0; i < CELL_LIST_LIMIT_DEFAULT + 2; i++) {
				named.push((await create_cell(app, { kind: 'note', data: {}, headers: h })).id);
			}
			const { id: hidden } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: stranger.create_session_headers()
			});
			const { id: deleted } = await create_cell(app, { kind: 'note', data: {}, headers: h });
			assert.ok((await call(app, cell_delete_action_spec, { cell_id: deleted }, h)).ok);
			const ids: Array<Uuid> = [...named, hidden, deleted];
			while (ids.length < CELL_LIST_LIMIT_MAX) ids.push(create_uuid());
			const res = await call(app, cell_list_action_spec, { ids }, h);
			assert.ok(res.ok, JSON.stringify(res));
			assert.deepStrictEqual(new Set(res.result.items.map((c) => c.id)), new Set(named));
			assert.strictEqual(res.result.next_cursor, null);
		});

		test('a page field beside a batch is refused; a filter combines with it', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_ids_unpaged' });
			const h = owner.create_session_headers();
			const { id: a } = await create_cell(app, { kind: 'apple', data: {}, headers: h });
			const { id: b } = await create_cell(app, { kind: 'banana', data: {}, headers: h });
			for (const extra of [
				{ limit: 1 },
				{ cursor: `v1.cell_cd.1.${a}` },
				{ order_by: 'created_at' },
				{ order_direction: 'desc' }
			] as const) {
				const res = await call(app, cell_list_action_spec, { ids: [a, b], ...extra }, h);
				assert.ok(!res.ok, JSON.stringify(extra));
				assert.strictEqual(res.status, 400);
				assert.strictEqual(error_reason(res), ERROR_CELL_LIST_IDS_UNPAGED);
			}
			const filtered = await call(app, cell_list_action_spec, { ids: [a, b], kind: 'apple' }, h);
			assert.ok(filtered.ok, JSON.stringify(filtered));
			assert.deepStrictEqual(
				filtered.result.items.map((c) => c.id),
				[a]
			);
			const null_cursor = await call(app, cell_list_action_spec, { ids: [a], cursor: null }, h);
			assert.ok(null_cursor.ok, JSON.stringify(null_cursor));
		});
	});

	describe('parent_id', () => {
		test('lists the viewable children of one cell', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_parent' });
			const stranger = await app.create_account({ username: 'l_parent_stranger' });
			const h = owner.create_session_headers();
			const make = async (params: Partial<CellCreateInput>): Promise<Uuid> => {
				const res = await call(app, cell_create_action_spec, { data: {}, ...params }, h);
				assert.ok(res.ok, JSON.stringify(res));
				return res.result.cell.id;
			};
			const parent = await make({ visibility: 'public' });
			const public_child = await make({ parent_id: parent, visibility: 'public' });
			const private_child = await make({ parent_id: parent });
			await make({ parent_id: await make({}) });
			const children = async (headers: Record<string, string>): Promise<Set<string>> => {
				const res = await call(app, cell_list_action_spec, { parent_id: parent }, headers);
				assert.ok(res.ok, JSON.stringify(res));
				return new Set(res.result.items.map((c) => c.id));
			};
			assert.deepStrictEqual(await children(h), new Set([public_child, private_child]));
			assert.deepStrictEqual(
				await children(stranger.create_session_headers()),
				new Set([public_child])
			);
		});
	});

	describe('the level projection', () => {
		test('updated_by is null below edit and grant_count below manage', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_level_owner' });
			const editor = await app.create_account({ username: 'l_level_editor' });
			const viewer = await app.create_account({ username: 'l_level_viewer' });
			const h = owner.create_session_headers();
			const { id } = await create_cell(app, { kind: 'note', data: {}, headers: h });
			for (const [account, level] of [
				[editor, 'editor'],
				[viewer, 'viewer']
			] as const) {
				const g = await call(
					app,
					cell_grant_create_action_spec,
					{ cell_id: id, level, principal: { kind: 'actor', actor_id: account.actor.id } },
					h
				);
				assert.ok(g.ok, JSON.stringify(g));
			}
			const upd = await call(
				app,
				cell_update_action_spec,
				{ cell_id: id, data: { label: 'by the editor' } },
				editor.create_session_headers()
			);
			assert.ok(upd.ok, JSON.stringify(upd));
			// the editor's own update answers at its level: edit, not manage
			assert.strictEqual(upd.result.cell.updated_by, editor.actor.id);
			assert.strictEqual(upd.result.cell.grant_count, null);
			const seen = async (headers: Record<string, string>) => {
				const got = await call(app, cell_get_action_spec, { id }, headers);
				assert.ok(got.ok, JSON.stringify(got));
				const listed = await call(app, cell_list_action_spec, { ids: [id] }, headers);
				assert.ok(listed.ok, JSON.stringify(listed));
				return [got.result.cell, listed.result.items[0]!].map((c) => ({
					updated_by: c.updated_by,
					grant_count: c.grant_count
				}));
			};
			const as_manager = { updated_by: editor.actor.id, grant_count: 2 };
			const as_editor = { updated_by: editor.actor.id, grant_count: null };
			const as_viewer = { updated_by: null, grant_count: null };
			assert.deepStrictEqual(await seen(h), [as_manager, as_manager]);
			assert.deepStrictEqual(await seen(editor.create_session_headers()), [as_editor, as_editor]);
			assert.deepStrictEqual(await seen(viewer.create_session_headers()), [as_viewer, as_viewer]);
		});
	});

	describe('shared_with: me', () => {
		test('lists grant-admitted cells, excludes owned, enriches cell_grants', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'sw_owner' });
			const viewer = await app.create_account({ username: 'sw_viewer' });
			const { id: shared } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			// A cell the viewer owns — must NOT appear under shared_with: me.
			await create_cell(app, { kind: 'note', data: {}, headers: viewer.create_session_headers() });
			// The grant-admit control: owner-owned but NOT granted to the viewer.
			// Without it the shared-with semi-join is untested — the two conjuncts
			// (created_by IS DISTINCT FROM caller AND a grant admits) select the
			// same set, so dropping the grant clause changes nothing. This is the
			// cell dropping it would leak.
			await create_cell(app, { kind: 'note', data: {}, headers: owner.create_session_headers() });

			const g = await call(
				app,
				cell_grant_create_action_spec,
				{
					cell_id: shared,
					level: 'viewer',
					principal: { kind: 'actor', actor_id: viewer.actor.id }
				},
				owner.create_session_headers()
			);
			assert.ok(g.ok, JSON.stringify(g));

			const res = await call(
				app,
				cell_list_action_spec,
				{ shared_with: 'me' },
				viewer.create_session_headers()
			);
			assert.ok(res.ok, JSON.stringify(res));
			assert.deepStrictEqual(
				res.result.items.map((c) => c.id),
				[shared]
			);
			assert.ok(res.result.cell_grants);
			assert.ok(res.result.cell_grants[shared]);
			assert.strictEqual(res.result.cell_grants[shared].length, 1);
		});
	});

	describe('null-auth guards + anonymous scope', () => {
		test('anonymous sees public-only', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'anon_owner' });
			const h = owner.create_session_headers();
			await create_cell(app, { kind: 'note', data: {}, visibility: 'public', headers: h });
			await create_cell(app, { kind: 'note', data: {}, headers: h }); // private

			const res = await call(app, cell_list_action_spec, {});
			assert.ok(res.ok, JSON.stringify(res));
			assert.ok(res.result.items.every((c) => c.visibility === 'public'));
			assert.strictEqual(res.result.items.length, 1);
		});

		test('null-auth created_by is rejected', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'anon_cb' });
			const res = await call(app, cell_list_action_spec, { created_by: owner.actor.id });
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(error_reason(res), ERROR_CELL_LIST_CREATED_BY_REQUIRES_AUTH);
		});

		test('an account-grain caller is refused created_by and shared_with', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'grain_owner' });
			// a second actor on the account: naming none in `acting`, the caller
			// acts as no actor
			await get_db().query(`INSERT INTO actor (account_id, name) VALUES ($1, $2)`, [
				owner.account.id,
				'grain_second'
			]);
			const h = owner.create_session_headers();
			for (const [params, reason] of [
				[{ created_by: owner.actor.id }, ERROR_CELL_LIST_CREATED_BY_REQUIRES_AUTH],
				[{ shared_with: 'me' }, ERROR_CELL_LIST_SHARED_WITH_REQUIRES_AUTH]
			] as const) {
				const res = await call(app, cell_list_action_spec, params, h);
				assert.ok(!res.ok, JSON.stringify(params));
				assert.strictEqual(res.status, 400);
				assert.strictEqual(error_reason(res), reason);
				const acting = await call(
					app,
					cell_list_action_spec,
					{ ...params, acting: owner.actor.id },
					h
				);
				assert.ok(acting.ok, JSON.stringify(acting));
			}
		});

		test('null-auth shared_with is rejected', async () => {
			const app = await create_cell_test_app(get_db);
			const res = await call(app, cell_list_action_spec, { shared_with: 'me' });
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(error_reason(res), ERROR_CELL_LIST_SHARED_WITH_REQUIRES_AUTH);
		});
	});

	describe('no-hub global path uniqueness', () => {
		test('a duplicate active path is rejected', async () => {
			const app = await create_cell_test_app(get_db);
			const admin = await app.create_account({ username: 'dup_admin', roles: [ROLE_ADMIN] });
			const h = admin.create_session_headers();
			await create_cell(app, { kind: 'note', data: {}, path: '/dup' as CellPath, headers: h });

			// Second create at the same global path violates idx_cell_path_unique
			// and surfaces as a clean conflict (409).
			const dup = await call(
				app,
				cell_create_action_spec,
				{ kind: 'note', data: {}, path: '/dup' as CellPath },
				h
			);
			assert.ok(!dup.ok);
			assert.strictEqual(dup.status, 409);
			assert.strictEqual(error_reason(dup), ERROR_CELL_PATH_TAKEN);
		});

		test('a soft-deleted cell frees its path for reuse', async () => {
			const app = await create_cell_test_app(get_db);
			const admin = await app.create_account({ username: 'reuse_admin', roles: [ROLE_ADMIN] });
			const h = admin.create_session_headers();
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				path: '/reuse' as CellPath,
				headers: h
			});

			const del = await call(app, cell_delete_action_spec, { cell_id: id }, h);
			assert.ok(del.ok, JSON.stringify(del));

			// The partial unique index is scoped to `deleted_at IS NULL`, so
			// the tombstone frees `/reuse`.
			const reuse = await call(
				app,
				cell_create_action_spec,
				{ kind: 'note', data: {}, path: '/reuse' as CellPath },
				h
			);
			assert.ok(reuse.ok, JSON.stringify(reuse));
			assert.strictEqual(reuse.result.cell.path, '/reuse');
		});
	});
});
