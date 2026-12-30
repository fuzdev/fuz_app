/**
 * `cell_clone` coverage — the second-pass gap left by the focused checklist.
 *
 * - shallow clone: new owner = caller, `path` nulled, zero grants, shares
 *   item + field edges with the source.
 * - deep clone (depth=1): direct children are cloned as new caller-owned
 *   cells; field edges still shallow-share targets.
 * - `with_data_patch` patch-last merge; a clone preserves the source's
 *   `kind`, and a `with_data_patch` carrying a `kind` key is rejected
 *   (`ERROR_CELL_KIND_IN_DATA` — kind is the immutable top-level column).
 * - 404 IDOR mask when the source is unviewable.
 * - audit `cell_clone` envelope (`original_id` / `new_id` / `deep` /
 *   `item_count`) — no skipped-item count, so the source's hidden-item
 *   count can't leak to the cloner via the clone's audit trail.
 * - bounds: 400 `ERROR_CELL_CLONE_TOO_LARGE` past the edge limit (shallow and
 *   deep) and past the bytes written (the patched root and, deep, each
 *   item cell), counting viewable edges alone, and past the JSON tokens of one
 *   request in any one cell written.
 * - REGRESSION (strict-visibility edge copy): clone must NOT copy item / field
 *   edges whose target the caller can't view — verified by inspecting the
 *   raw `cell_item` / `cell_field` rows on the clone.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	cell_clone_action_spec,
	cell_get_action_spec,
	CELL_CLONE_DATA_BYTES_MAX,
	CELL_RELATIONS_BUNDLE_LIMIT,
	ERROR_CELL_CLONE_TOO_LARGE,
	ERROR_CELL_KIND_IN_DATA,
	ERROR_CELL_NOT_FOUND,
	type CellCloneInput
} from '#lib/auth/cell_action_specs.ts';
import {
	cell_item_insert_action_spec,
	type CellItemPosition
} from '#lib/auth/cell_item_action_specs.ts';
import {
	cell_field_set_action_spec,
	type CellFieldName
} from '#lib/auth/cell_field_action_specs.ts';
import { query_audit_log_find_with_usernames } from '#lib/auth/audit_log_queries.ts';
import { fractional_indices_between } from '@fuzdev/fuz_util/fractional_index.ts';
import { MAX_JSON_TOKENS } from '#lib/http/inbound_budget.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { Db } from '#lib/db/db.ts';
import type { TestApp, TestAccount } from '#lib/testing/test_app.ts';
import { create_cell_test_app, create_cell, call } from './cell_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

/** Wire `pub_child` + `priv_child` under `parent` as items AND fields. */
const wire_children = async (
	app: TestApp,
	owner: TestAccount,
	list_id: Uuid,
	pub_child: Uuid,
	priv_child: Uuid
): Promise<void> => {
	const headers = owner.create_session_headers();
	const [p0, p1] = fractional_indices_between(null, null, 2);
	for (const [pos, child] of [
		[p0!, pub_child],
		[p1!, priv_child]
	] as const) {
		const r = await call(
			app,
			cell_item_insert_action_spec,
			{ list_id, item_id: child, position: pos as CellItemPosition },
			headers
		);
		assert.ok(r.ok, JSON.stringify(r));
	}
	for (const [name, child] of [
		['pub_link', pub_child],
		['priv_link', priv_child]
	] as const) {
		const r = await call(
			app,
			cell_field_set_action_spec,
			{ source_id: list_id, name: name as CellFieldName, target_id: child },
			headers
		);
		assert.ok(r.ok, JSON.stringify(r));
	}
};

/** Raw child ids on a clone's `cell_item` rows (bypasses the visibility filter on relation reads). */
const raw_item_children = (db: Db, list_id: Uuid): Promise<Array<{ item_id: Uuid }>> =>
	db.query(`SELECT item_id FROM cell_item WHERE list_id = $1`, [list_id]);

/** Raw field targets on a clone's `cell_field` rows. */
const raw_field_targets = (db: Db, source_id: Uuid): Promise<Array<{ target_id: Uuid }>> =>
	db.query(`SELECT target_id FROM cell_field WHERE source_id = $1`, [source_id]);

/** Put `item_id` at `count` positions under `list_id`, past the RPC budget. */
const seed_items = (db: Db, list_id: Uuid, item_id: Uuid, count: number): Promise<unknown> =>
	db.query(
		`INSERT INTO cell_item (list_id, position, item_id)
		 SELECT $1, 'a' || lpad(n::text, 6, '0') || '1', $2 FROM generate_series(1, $3::int) AS n`,
		[list_id, item_id, count]
	);

/** Point `count` fields of `source_id` at `target_id`. */
const seed_fields = (db: Db, source_id: Uuid, target_id: Uuid, count: number): Promise<unknown> =>
	db.query(
		`INSERT INTO cell_field (source_id, name, target_id)
		 SELECT $1, 'f' || n, $2 FROM generate_series(1, $3::int) AS n`,
		[source_id, target_id, count]
	);

const count_cells = async (db: Db): Promise<number> =>
	(await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM cell`))[0]!.n;

describe_db('cell_clone', (get_db) => {
	describe('shallow clone basics', () => {
		test('new owner is the caller, path is nulled, zero grants, edges shared', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'cl_owner' });
			const cloner = await app.create_account({ username: 'cl_cloner' });

			// Public source so the cloner can view it.
			const { id: child } = await create_cell(app, {
				kind: 'note',
				data: { label: 'shared-child' },
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const { id: source } = await create_cell(app, {
				kind: 'collection',
				data: { label: 'src' },
				visibility: 'public',
				items: [child],
				headers: owner.create_session_headers()
			});

			const res = await call(
				app,
				cell_clone_action_spec,
				{ original_id: source },
				cloner.create_session_headers()
			);
			assert.ok(res.ok, JSON.stringify(res));
			const clone = res.result.cell;
			assert.notStrictEqual(clone.id, source);
			assert.strictEqual(clone.created_by, cloner.actor.id);
			assert.strictEqual(clone.path, null);
			assert.strictEqual(clone.grant_count, 0);
			assert.strictEqual(clone.data.label, 'src');

			// Shallow shares the child edge (same target id).
			const rows = await raw_item_children(get_db(), clone.id);
			assert.deepStrictEqual(
				rows.map((r) => r.item_id),
				[child]
			);
		});

		test('with_data_patch merges patch-last', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'cl_patch' });
			const { id: source } = await create_cell(app, {
				kind: 'note',
				data: { label: 'orig', summary: 'keep' },
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const res = await call(
				app,
				cell_clone_action_spec,
				{ original_id: source, with_data_patch: { label: 'patched' } },
				owner.create_session_headers()
			);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.cell.data.label, 'patched');
			assert.strictEqual(res.result.cell.data.summary, 'keep');
			// The clone inherits the source's kind verbatim (top-level column).
			assert.strictEqual(res.result.cell.kind, 'note');
		});
	});

	describe('kind + authz guards', () => {
		test('clone preserves the source kind; a kind key in with_data_patch is rejected', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'cl_kind' });
			const { id: source } = await create_cell(app, {
				kind: 'note',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});

			// A plain clone inherits the source's kind — kind is the immutable
			// top-level column, fixed at birth.
			const ok = await call(
				app,
				cell_clone_action_spec,
				{ original_id: source },
				owner.create_session_headers()
			);
			assert.ok(ok.ok, JSON.stringify(ok));
			assert.strictEqual(ok.result.cell.kind, 'note');

			// A `with_data_patch` can never reach the kind column — a stray `kind`
			// key inside the patch `data` is rejected fail-loud.
			const res = await call(
				app,
				cell_clone_action_spec,
				{ original_id: source, with_data_patch: { kind: 'event' } },
				owner.create_session_headers()
			);
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 400);
			assert.strictEqual((res.error.data as { reason?: string }).reason, ERROR_CELL_KIND_IN_DATA);
		});

		test('cloning an unviewable source 404s (IDOR mask)', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'cl_priv_owner' });
			const stranger = await app.create_account({ username: 'cl_stranger' });
			const { id: source } = await create_cell(app, {
				kind: 'note',
				data: {}, // private
				headers: owner.create_session_headers()
			});
			const res = await call(
				app,
				cell_clone_action_spec,
				{ original_id: source },
				stranger.create_session_headers()
			);
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 404);
			assert.strictEqual((res.error.data as { reason?: string }).reason, ERROR_CELL_NOT_FOUND);
		});
	});

	describe('deep clone (depth=1)', () => {
		test('direct children are cloned as new caller-owned cells', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'cl_deep_owner' });
			const { id: child } = await create_cell(app, {
				kind: 'note',
				data: { label: 'kid' },
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const { id: source } = await create_cell(app, {
				kind: 'collection',
				data: {},
				visibility: 'public',
				items: [child],
				headers: owner.create_session_headers()
			});

			const res = await call(
				app,
				cell_clone_action_spec,
				{ original_id: source, deep: true },
				owner.create_session_headers()
			);
			assert.ok(res.ok, JSON.stringify(res));

			// The cloned item points at a NEW cell (not the original child).
			const rows = await raw_item_children(get_db(), res.result.cell.id);
			assert.strictEqual(rows.length, 1);
			assert.notStrictEqual(rows[0]!.item_id, child);

			// The new child is owned by the cloner and carries the kid's data.
			const got = await call(
				app,
				cell_get_action_spec,
				{ id: rows[0]!.item_id },
				owner.create_session_headers()
			);
			assert.ok(got.ok, JSON.stringify(got));
			assert.strictEqual(got.result.cell.created_by, owner.actor.id);
			assert.strictEqual(got.result.cell.data.label, 'kid');
		});
	});

	describe('bounds', () => {
		const setup = async (child_data: Record<string, unknown>, child_visibility?: 'public') => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'cl_bound_owner' });
			const cloner = await app.create_account({ username: 'cl_bound_cloner' });
			const { id: child } = await create_cell(app, {
				kind: 'note',
				data: child_data,
				visibility: child_visibility,
				headers: owner.create_session_headers()
			});
			const { id: source } = await create_cell(app, {
				kind: 'collection',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const clone = (deep: boolean, with_data_patch?: CellCloneInput['with_data_patch']) =>
				call(
					app,
					cell_clone_action_spec,
					{ original_id: source, deep, with_data_patch },
					cloner.create_session_headers()
				);
			return { child, source, clone };
		};

		const assert_too_large = (
			res: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['clone']>>
		): void => {
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(
				(res.error.data as { reason?: string }).reason,
				ERROR_CELL_CLONE_TOO_LARGE
			);
		};

		/**
		 * Past half the byte bound, so one copy fits and two don't.
		 */
		const heavy = {
			parts: Array.from({ length: Math.ceil(CELL_CLONE_DATA_BYTES_MAX / 2 / 2000) }, () =>
				'x'.repeat(2000)
			)
		};

		test.each([false, true])(
			'items: the limit clones, one more refuses (deep %s)',
			async (deep) => {
				const { child, source, clone } = await setup({ label: 'kid' }, 'public');
				await seed_items(get_db(), source, child, CELL_RELATIONS_BUNDLE_LIMIT);
				const at_limit = await clone(deep);
				assert.ok(at_limit.ok, JSON.stringify(at_limit));
				const copied = await raw_item_children(get_db(), at_limit.result.cell.id);
				assert.strictEqual(copied.length, CELL_RELATIONS_BUNDLE_LIMIT);

				await get_db().query(
					`INSERT INTO cell_item (list_id, position, item_id) VALUES ($1, 'b1', $2)`,
					[source, child]
				);
				const before = await count_cells(get_db());
				assert_too_large(await clone(deep));
				assert.strictEqual(await count_cells(get_db()), before, 'a refused clone wrote a cell');
			}
		);

		test('fields: the limit clones, one more refuses', async () => {
			const { child, source, clone } = await setup({ label: 'kid' }, 'public');
			await seed_fields(get_db(), source, child, CELL_RELATIONS_BUNDLE_LIMIT);
			const at_limit = await clone(false);
			assert.ok(at_limit.ok, JSON.stringify(at_limit));
			await get_db().query(
				`INSERT INTO cell_field (source_id, name, target_id) VALUES ($1, 'one_more', $2)`,
				[source, child]
			);
			assert_too_large(await clone(false));
		});

		test('bytes: one child at two positions weighs twice, and only deep', async () => {
			const { child, source, clone } = await setup(heavy, 'public');
			await seed_items(get_db(), source, child, 1);
			const one = await clone(true);
			assert.ok(one.ok, 'one copy is under the bound');
			// the root and the children share one total: each half fits alone
			assert_too_large(await clone(true, { more: heavy.parts }));
			await get_db().query(
				`INSERT INTO cell_item (list_id, position, item_id) VALUES ($1, 'b1', $2)`,
				[source, child]
			);
			const before = await count_cells(get_db());
			assert_too_large(await clone(true));
			assert.strictEqual(await count_cells(get_db()), before, 'a refused clone wrote a cell');
			const shallow = await clone(false);
			assert.ok(shallow.ok, 'a shallow clone copies no child');
		});

		test('bytes: a patched root weighs, so cloning a clone cannot grow a cell', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'cl_grow' });
			const headers = owner.create_session_headers();
			const { id: source } = await create_cell(app, { kind: 'note', data: {}, headers });
			const first = await call(
				app,
				cell_clone_action_spec,
				{ original_id: source, with_data_patch: { one: heavy.parts } },
				headers
			);
			assert.ok(first.ok, 'one patch is under the bound');
			const before = await count_cells(get_db());
			assert_too_large(
				await call(
					app,
					cell_clone_action_spec,
					{ original_id: first.result.cell.id, with_data_patch: { two: heavy.parts } },
					headers
				)
			);
			assert.strictEqual(await count_cells(get_db()), before, 'a refused clone wrote a cell');
		});

		test('tokens: an item past what a request may hold refuses a deep clone, before a write', async () => {
			const { child, source, clone } = await setup({ label: 'kid' }, 'public');
			await seed_items(get_db(), source, child, 1);
			// no request could write it: an object, a key, an array, and its numbers
			const set_child_numbers = (count: number) =>
				get_db().query(`UPDATE cell SET data = $2::jsonb WHERE id = $1`, [
					child,
					JSON.stringify({ n: Array.from({ length: count }, () => 1) })
				]);
			await set_child_numbers(MAX_JSON_TOKENS - 2);
			const before = await count_cells(get_db());
			assert_too_large(await clone(true));
			assert.strictEqual(await count_cells(get_db()), before, 'a refused clone wrote a cell');
			const shallow = await clone(false);
			assert.ok(shallow.ok, 'a shallow clone copies no child');
			await set_child_numbers(MAX_JSON_TOKENS - 3);
			const at_cap = await clone(true);
			assert.ok(at_cap.ok, JSON.stringify(at_cap));
		});

		test('a kind in the patch answers before the bound', async () => {
			const { child, source, clone } = await setup({ label: 'kid' }, 'public');
			await seed_items(get_db(), source, child, CELL_RELATIONS_BUNDLE_LIMIT + 1);
			const res = await clone(false, { kind: 'event' });
			assert.ok(!res.ok);
			assert.strictEqual((res.error.data as { reason?: string }).reason, ERROR_CELL_KIND_IN_DATA);
		});

		test('hidden children count toward neither bound', async () => {
			const { child, source, clone } = await setup(heavy);
			await seed_items(get_db(), source, child, CELL_RELATIONS_BUNDLE_LIMIT + 1);
			await seed_fields(get_db(), source, child, CELL_RELATIONS_BUNDLE_LIMIT + 1);
			const res = await clone(true);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual((await raw_item_children(get_db(), res.result.cell.id)).length, 0);
			assert.strictEqual((await raw_field_targets(get_db(), res.result.cell.id)).length, 0);
		});

		test('a deep clone whose only child is deleted clones empty', async () => {
			const { child, source, clone } = await setup({ label: 'kid' }, 'public');
			await seed_items(get_db(), source, child, 1);
			await get_db().query(`UPDATE cell SET deleted_at = NOW() WHERE id = $1`, [child]);
			const res = await clone(true);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual((await raw_item_children(get_db(), res.result.cell.id)).length, 0);
		});
	});

	describe('strict-visibility edge copy (regression)', () => {
		test('shallow clone skips item + field edges to unviewable cells', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'cl_vis_owner' });
			const cloner = await app.create_account({ username: 'cl_vis_cloner' });

			const { id: parent } = await create_cell(app, {
				kind: 'collection',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const { id: pub_child } = await create_cell(app, {
				kind: 'note',
				data: { label: 'pub' },
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const { id: priv_child } = await create_cell(app, {
				kind: 'note',
				data: { label: 'secret' }, // private, owned by owner
				headers: owner.create_session_headers()
			});
			await wire_children(app, owner, parent, pub_child, priv_child);

			const res = await call(
				app,
				cell_clone_action_spec,
				{ original_id: parent },
				cloner.create_session_headers()
			);
			assert.ok(res.ok, JSON.stringify(res));
			const clone_id = res.result.cell.id;

			// Only the viewable child's edges are carried over — inspecting the
			// raw rows proves the private edge was never written (it would be
			// invisible to a visibility-filtered read either way).
			const items = await raw_item_children(get_db(), clone_id);
			assert.deepStrictEqual(
				items.map((r) => r.item_id),
				[pub_child]
			);
			const fields = await raw_field_targets(get_db(), clone_id);
			assert.deepStrictEqual(
				fields.map((r) => r.target_id),
				[pub_child]
			);

			// The dropped item is NOT reported anywhere — no skipped-child count
			// in the audit envelope, so the source's hidden-child count can't
			// leak to the cloner (who owns and can audit the clone).
			const audit = await query_audit_log_find_with_usernames(
				{ db: get_db() },
				{ event_type: 'cell_clone' }
			);
			const meta = audit[0]!.metadata as { new_id: Uuid; skipped_item_count?: number };
			assert.strictEqual(meta.new_id, clone_id);
			assert.strictEqual(meta.skipped_item_count, undefined);
		});

		test('deep clone silently skips unviewable children (no count leak)', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'cl_vis_deep_owner' });
			const cloner = await app.create_account({ username: 'cl_vis_deep_cloner' });

			const { id: parent } = await create_cell(app, {
				kind: 'collection',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const { id: pub_child } = await create_cell(app, {
				kind: 'note',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const { id: priv_child } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			await wire_children(app, owner, parent, pub_child, priv_child);

			const res = await call(
				app,
				cell_clone_action_spec,
				{ original_id: parent, deep: true },
				cloner.create_session_headers()
			);
			assert.ok(res.ok, JSON.stringify(res));

			const items = await raw_item_children(get_db(), res.result.cell.id);
			assert.strictEqual(items.length, 1, 'only the viewable child cloned');

			const audit = await query_audit_log_find_with_usernames(
				{ db: get_db() },
				{ event_type: 'cell_clone' }
			);
			const meta = audit[0]!.metadata as {
				deep: boolean;
				item_count: number;
				skipped_item_count?: number;
			};
			assert.strictEqual(meta.deep, true);
			assert.strictEqual(meta.item_count, 1);
			// No skipped-child count surfaced — the hidden child's existence
			// must not leak to the cloner via the clone's audit trail.
			assert.strictEqual(meta.skipped_item_count, undefined);
		});
	});
});
