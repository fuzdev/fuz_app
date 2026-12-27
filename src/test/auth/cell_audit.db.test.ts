/**
 * Cell audit coverage — the second-pass gap left by the focused checklist.
 *
 * - emission: each mutation verb writes its registered audit event with the
 *   expected envelope shape.
 * - completeness: the set of event types actually emitted equals the
 *   `cell_audit_events` registry keys (no unknown-event drift, no dead
 *   registry entries).
 * - idempotent no-op deletes (`cell_field_remove` / `cell_item_remove` with
 *   no matching row) emit nothing.
 * - `cell_audit_find` admin-only gate: a global admin reads the timeline;
 *   the owner, viewers, editors, and any authed caller on a public cell get
 *   the 404 a missing id gets, as does an admin on a missing or deleted
 *   cell; the wire shape carries no `ip`.
 * - `cell_audit_find` relation keys: a cell named only as a relation event's
 *   `target_id` / `item_id` / `new_id` still reaches its own timeline, so
 *   `CELL_AUDIT_METADATA_KEYS` can't lose a key silently.
 * - `cell_audit_find` paging: `seq_before` walks every row with no gap or
 *   duplicate, a flood of newer rows hides no older one, and the bounds on
 *   `limit` / `seq_before` refuse with `invalid_params` before the admin gate.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { is } from '@fuzdev/fuz_schema/schema.ts';

import {
	cell_update_action_spec,
	cell_delete_action_spec,
	cell_clone_action_spec,
	ERROR_CELL_NOT_FOUND
} from '#lib/auth/cell_action_specs.ts';
import {
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec
} from '#lib/auth/cell_grant_action_specs.ts';
import {
	cell_field_set_action_spec,
	cell_field_remove_action_spec,
	type CellFieldName
} from '#lib/auth/cell_field_action_specs.ts';
import {
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	cell_item_remove_action_spec,
	type CellItemPosition
} from '#lib/auth/cell_item_action_specs.ts';
import {
	cell_audit_find_action_spec,
	CELL_AUDIT_FIND_LIMIT_DEFAULT,
	CELL_AUDIT_FIND_LIMIT_MAX,
	CellAuditEventJson
} from '#lib/auth/cell_audit_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { cell_audit_events } from '#lib/auth/cell_audit_events.ts';
import { query_audit_log_find_with_usernames } from '#lib/auth/audit_log_queries.ts';
import { fractional_index_between } from '@fuzdev/fuz_util/fractional_index.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { ROLE_ADMIN, ROLE_KEEPER } from '#lib/auth/role_schema.ts';
import { create_cell_test_app, create_cell, call } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';
import type { Db } from '#lib/db/db.ts';

/** An id no cell has: the answer a refusal must match. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000' as Uuid;

/**
 * Write `count` audit rows naming `cell_id`, as a flood of relation events
 * pointing at it would, in one statement.
 */
const flood_audit_rows = async (db: Db, cell_id: Uuid, count: number): Promise<void> => {
	await db.query(
		`INSERT INTO audit_log (event_type, outcome, metadata)
		 SELECT 'cell_field_set', 'success', jsonb_build_object('target_id', $1::text)
		 FROM generate_series(1, $2::int)`,
		[cell_id, count]
	);
};

describe_db('cell audit', (get_db) => {
	describe('emission + completeness', () => {
		test('every mutation verb emits exactly its registered event type', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'au_owner' });
			const other = await app.create_account({ username: 'au_other' });
			const h = owner.create_session_headers();

			// cell_create ×3
			const { id: parent } = await create_cell(app, { kind: 'collection', data: {}, headers: h });
			const { id: child_a } = await create_cell(app, { kind: 'note', data: {}, headers: h });
			const { id: child_b } = await create_cell(app, { kind: 'note', data: {}, headers: h });

			// cell_update
			assert.ok(
				(await call(app, cell_update_action_spec, { cell_id: parent, data: { label: 'x' } }, h)).ok
			);

			// cell_grant_create + cell_grant_revoke
			const granted = await call(
				app,
				cell_grant_create_action_spec,
				{
					cell_id: parent,
					level: 'viewer',
					principal: { kind: 'actor', actor_id: other.actor.id }
				},
				h
			);
			assert.ok(granted.ok, JSON.stringify(granted));
			assert.ok(
				(await call(app, cell_grant_revoke_action_spec, { grant_id: granted.result.grant.id }, h))
					.ok
			);

			// cell_field_set + cell_field_remove
			assert.ok(
				(
					await call(
						app,
						cell_field_set_action_spec,
						{ source_id: parent, name: 'link' as CellFieldName, target_id: child_a },
						h
					)
				).ok
			);
			assert.ok(
				(
					await call(
						app,
						cell_field_remove_action_spec,
						{ source_id: parent, name: 'link' as CellFieldName },
						h
					)
				).ok
			);

			// cell_item_insert + cell_item_move + cell_item_remove
			const pos1 = fractional_index_between(null, null) as CellItemPosition;
			assert.ok(
				(
					await call(
						app,
						cell_item_insert_action_spec,
						{ list_id: parent, item_id: child_a, position: pos1 },
						h
					)
				).ok
			);
			const pos2 = fractional_index_between(pos1, null) as CellItemPosition;
			assert.ok(
				(
					await call(
						app,
						cell_item_move_action_spec,
						{ list_id: parent, position: pos1, new_position: pos2 },
						h
					)
				).ok
			);
			assert.ok(
				(await call(app, cell_item_remove_action_spec, { list_id: parent, position: pos2 }, h)).ok
			);

			// cell_clone
			assert.ok((await call(app, cell_clone_action_spec, { original_id: parent }, h)).ok);

			// cell_delete
			assert.ok((await call(app, cell_delete_action_spec, { cell_id: child_b }, h)).ok);

			const rows = await query_audit_log_find_with_usernames({ db: get_db() }, { limit: 200 });
			const emitted = new Set(rows.map((r) => r.event_type));
			const registered = new Set(Object.keys(cell_audit_events));

			// No unknown-event drift, and no dead registry entry: the emitted
			// set equals the registry exactly.
			assert.deepStrictEqual(emitted, registered);
			// This single test drives every cell mutation verb sequentially (~20
			// awaited RPCs). Over the native pglet leg each is a TCP round-trip +
			// transaction, so the default 5s is tight (the in-process pglite / wasm
			// legs make it comfortably). Give it headroom so it's not transport-flaky.
		}, 30_000);

		test('a no-op field/item remove emits no audit event', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'au_noop' });
			const h = owner.create_session_headers();
			const { id } = await create_cell(app, { kind: 'note', data: {}, headers: h });

			// Delete a field / item slot that was never set — idempotent ok,
			// `deleted: false`, and crucially no audit row.
			const fd = await call(
				app,
				cell_field_remove_action_spec,
				{ source_id: id, name: 'absent' as CellFieldName },
				h
			);
			assert.ok(fd.ok && !fd.result.removed, JSON.stringify(fd));
			const id_pos = fractional_index_between(null, null) as CellItemPosition;
			const itd = await call(
				app,
				cell_item_remove_action_spec,
				{ list_id: id, position: id_pos },
				h
			);
			assert.ok(itd.ok && !itd.result.removed, JSON.stringify(itd));

			const rows = await query_audit_log_find_with_usernames({ db: get_db() }, { limit: 50 });
			const types = rows.map((r) => r.event_type);
			assert.ok(!types.includes('cell_field_remove'), 'no field-remove event');
			assert.ok(!types.includes('cell_item_remove'), 'no item-remove event');
		});
	});

	describe('cell_audit_find admin-only gate', () => {
		test('an admin reads the timeline; owner / viewer / editor get the 404 a missing id gets', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'al_owner' });
			const viewer = await app.create_account({ username: 'al_viewer' });
			const editor = await app.create_account({ username: 'al_editor' });
			const admin = await app.create_account({ username: 'al_admin', roles: [ROLE_ADMIN] });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});

			for (const [acct, level] of [
				[viewer, 'viewer'],
				[editor, 'editor']
			] as const) {
				const g = await call(
					app,
					cell_grant_create_action_spec,
					{ cell_id: id, level, principal: { kind: 'actor', actor_id: acct.actor.id } },
					owner.create_session_headers()
				);
				assert.ok(g.ok, JSON.stringify(g));
			}

			// Admin: allowed, timeline populated (the create + the two grants).
			const as_admin = await call(
				app,
				cell_audit_find_action_spec,
				{ cell_id: id },
				admin.create_session_headers()
			);
			assert.ok(as_admin.ok, JSON.stringify(as_admin));
			assert.ok(as_admin.result.events.some((e) => e.event_type === 'cell_create'));
			// Wire shape carries no `ip` (PII dropped) — strict parse + key check.
			for (const ev of as_admin.result.events) {
				assert.ok(is(CellAuditEventJson, ev), JSON.stringify(ev));
				assert.ok(!('ip' in ev), 'no ip on the wire');
			}

			// Owner, viewer, editor: each answer is a missing id's.
			const miss = await call(
				app,
				cell_audit_find_action_spec,
				{ cell_id: NIL_UUID },
				owner.create_session_headers()
			);
			assert.ok(!miss.ok);
			assert.strictEqual(miss.status, 404);
			assert.strictEqual(error_reason(miss), ERROR_CELL_NOT_FOUND);
			for (const acct of [owner, viewer, editor]) {
				const res = await call(
					app,
					cell_audit_find_action_spec,
					{ cell_id: id },
					acct.create_session_headers()
				);
				assert.ok(!res.ok, acct.account.username);
				assert.deepStrictEqual(
					{ status: res.status, error: res.error },
					{ status: miss.status, error: miss.error },
					acct.account.username
				);
			}
		});

		test('a public cell does not expose its timeline to a non-admin authed caller', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'al_pub_owner' });
			const stranger = await app.create_account({ username: 'al_pub_stranger' });
			// the keeper role confers no admin reach
			const keeper = await app.create_account({ username: 'al_pub_keeper', roles: [ROLE_KEEPER] });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			// Each can VIEW the public cell, but the audit timeline is admin-only
			// — none may read who touched it.
			for (const acct of [owner, stranger, keeper]) {
				const res = await call(
					app,
					cell_audit_find_action_spec,
					{ cell_id: id },
					acct.create_session_headers()
				);
				assert.ok(!res.ok, acct.account.username);
				assert.strictEqual(res.status, 404);
				assert.strictEqual(error_reason(res), ERROR_CELL_NOT_FOUND);
			}
		});

		test('an admin gets the 404 for a missing or deleted cell', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'al_del_owner' });
			const admin = await app.create_account({ username: 'al_del_admin', roles: [ROLE_ADMIN] });
			const admin_h = admin.create_session_headers();
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			assert.ok(
				(await call(app, cell_audit_find_action_spec, { cell_id: id }, admin_h)).ok,
				'the admin reads the live cell'
			);
			const deleted = await call(
				app,
				cell_delete_action_spec,
				{ cell_id: id },
				owner.create_session_headers()
			);
			assert.ok(deleted.ok, JSON.stringify(deleted));

			const miss = await call(app, cell_audit_find_action_spec, { cell_id: NIL_UUID }, admin_h);
			assert.ok(!miss.ok);
			assert.strictEqual(miss.status, 404);
			assert.strictEqual(error_reason(miss), ERROR_CELL_NOT_FOUND);
			const gone = await call(app, cell_audit_find_action_spec, { cell_id: id }, admin_h);
			assert.ok(!gone.ok);
			assert.deepStrictEqual(
				{ status: gone.status, error: gone.error },
				{ status: miss.status, error: miss.error }
			);
		});

		// The timeline matches on six metadata keys, and only `cell_id` is
		// exercised by the tests above — a cell reached solely through a
		// relation event's `target_id` / `item_id` / `new_id` would drop off
		// its own timeline silently if `CELL_AUDIT_METADATA_KEYS` (in
		// `db/cell_audit_queries.ts`) lost a key or an envelope renamed one.
		// This drives the relation verbs on a parent and then reads the
		// *related* cells' timelines, where `cell_id` never names them.
		test('the timeline reaches a cell named only by a relation key', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'al_rel_owner' });
			const admin = await app.create_account({ username: 'al_rel_admin', roles: [ROLE_ADMIN] });
			const h = owner.create_session_headers();
			const admin_h = admin.create_session_headers();
			const { id: parent } = await create_cell(app, {
				kind: 'collection',
				data: {},
				headers: h
			});
			const { id: child } = await create_cell(app, { kind: 'note', data: {}, headers: h });

			// `cell_field_set` names `child` as `target_id` only.
			assert.ok(
				(
					await call(
						app,
						cell_field_set_action_spec,
						{ source_id: parent, name: 'link' as CellFieldName, target_id: child },
						h
					)
				).ok
			);
			// `cell_item_insert` names `child` as `item_id` only.
			const position = fractional_index_between(null, null) as CellItemPosition;
			assert.ok(
				(
					await call(
						app,
						cell_item_insert_action_spec,
						{ list_id: parent, item_id: child, position },
						h
					)
				).ok
			);
			// `cell_clone` names the new cell as `new_id` only.
			const cloned = await call(app, cell_clone_action_spec, { original_id: parent }, h);
			assert.ok(cloned.ok, JSON.stringify(cloned));

			const timeline = async (cell_id: Uuid): Promise<Set<string>> => {
				const res = await call(app, cell_audit_find_action_spec, { cell_id }, admin_h);
				assert.ok(res.ok, JSON.stringify(res));
				return new Set(res.result.events.map((e) => e.event_type));
			};

			const child_events = await timeline(child);
			assert.ok(child_events.has('cell_field_set'), 'reached via target_id');
			assert.ok(child_events.has('cell_item_insert'), 'reached via item_id');

			const clone_events = await timeline(cloned.result.cell.id);
			assert.ok(clone_events.has('cell_clone'), 'reached via new_id');

			// `source_id` names the parent on the field event, `original_id` on the clone event.
			const parent_events = await timeline(parent);
			assert.ok(parent_events.has('cell_field_set'), 'reached via source_id');
			assert.ok(parent_events.has('cell_clone'), 'reached via original_id');
			// `list_id` names it on the item event.
			assert.ok(parent_events.has('cell_item_insert'), 'reached via list_id');
		});
	});
	describe('cell_audit_find paging', () => {
		test('seq_before walks every row once, newest first', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'ap_walk_owner' });
			const admin = await app.create_account({ username: 'ap_walk_admin', roles: [ROLE_ADMIN] });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			// the timeline is an admin's to read
			const h = admin.create_session_headers();
			await flood_audit_rows(get_db(), id, 10);

			const all = await call(
				app,
				cell_audit_find_action_spec,
				{ cell_id: id, limit: CELL_AUDIT_FIND_LIMIT_MAX },
				h
			);
			assert.ok(all.ok, JSON.stringify(all));
			const expected = all.result.events.map((e) => e.seq);
			assert.strictEqual(expected.length, 11, 'the create and the ten flood rows');

			const walked: Array<number> = [];
			let seq_before: number | undefined;
			for (;;) {
				const page = await call(
					app,
					cell_audit_find_action_spec,
					{ cell_id: id, seq_before, limit: 3 },
					h
				);
				assert.ok(page.ok, JSON.stringify(page));
				const seqs = page.result.events.map((e) => e.seq);
				assert.ok(seqs.length <= 3);
				if (seqs.length === 0) break;
				walked.push(...seqs);
				seq_before = seqs.at(-1);
			}
			assert.deepStrictEqual(walked, expected);
			for (let i = 1; i < walked.length; i++) {
				assert.ok(walked[i]! < walked[i - 1]!, 'strictly newest first');
			}
		});

		test('a flood of newer rows hides no older one', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'ap_flood_owner' });
			const admin = await app.create_account({ username: 'ap_flood_admin', roles: [ROLE_ADMIN] });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			// the timeline is an admin's to read
			const h = admin.create_session_headers();
			const flood = CELL_AUDIT_FIND_LIMIT_MAX + CELL_AUDIT_FIND_LIMIT_DEFAULT;
			await flood_audit_rows(get_db(), id, flood);

			const first = await call(app, cell_audit_find_action_spec, { cell_id: id }, h);
			assert.ok(first.ok, JSON.stringify(first));
			assert.strictEqual(first.result.events.length, CELL_AUDIT_FIND_LIMIT_DEFAULT);
			assert.ok(!first.result.events.some((e) => e.event_type === 'cell_create'));

			const types: Array<string> = [];
			let seq_before: number | undefined;
			for (;;) {
				const page = await call(
					app,
					cell_audit_find_action_spec,
					{ cell_id: id, seq_before, limit: CELL_AUDIT_FIND_LIMIT_MAX },
					h
				);
				assert.ok(page.ok, JSON.stringify(page));
				if (page.result.events.length === 0) break;
				types.push(...page.result.events.map((e) => e.event_type));
				seq_before = page.result.events.at(-1)!.seq;
			}
			assert.strictEqual(types.length, flood + 1);
			assert.strictEqual(types.at(-1), 'cell_create', 'the oldest row is reachable');
		});

		test('limit and seq_before bounds', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'ap_bounds_owner' });
			const stranger = await app.create_account({ username: 'ap_bounds_stranger' });
			const admin = await app.create_account({ username: 'ap_bounds_admin', roles: [ROLE_ADMIN] });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const h = admin.create_session_headers();

			for (const limit of [1, CELL_AUDIT_FIND_LIMIT_MAX]) {
				const res = await call(app, cell_audit_find_action_spec, { cell_id: id, limit }, h);
				assert.ok(res.ok, JSON.stringify(res));
				assert.ok(res.result.events.length <= limit);
			}
			// The smallest cursor is valid and leaves nothing below it.
			const empty = await call(app, cell_audit_find_action_spec, { cell_id: id, seq_before: 1 }, h);
			assert.ok(empty.ok, JSON.stringify(empty));
			assert.deepStrictEqual(empty.result.events, []);

			const refused: Array<Record<string, unknown>> = [
				{ limit: 0 },
				{ limit: CELL_AUDIT_FIND_LIMIT_MAX + 1 },
				{ limit: 1.5 },
				{ limit: null },
				{ seq_before: 0 },
				{ seq_before: 1.5 },
				{ seq_before: Number.MAX_SAFE_INTEGER + 1 },
				{ seq_before: null },
				{ before: 1 },
				{ offset: 0 }
			];
			for (const extra of refused) {
				// The schema step runs before the admin gate: the owner and a
				// stranger are refused the same 400 as the admin, not the 404.
				for (const headers of [
					h,
					owner.create_session_headers(),
					stranger.create_session_headers()
				]) {
					const res = await call(
						app,
						cell_audit_find_action_spec,
						{ cell_id: id, ...extra },
						headers
					);
					assert.ok(!res.ok, JSON.stringify(extra));
					assert.strictEqual(res.status, 400, JSON.stringify(extra));
					assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
					assert.strictEqual(error_reason(res), undefined, 'a bounds refusal carries no reason');
				}
			}
			// In bounds, the stranger meets the 404 mask.
			const masked = await call(
				app,
				cell_audit_find_action_spec,
				{ cell_id: id, limit: 1 },
				stranger.create_session_headers()
			);
			assert.ok(!masked.ok);
			assert.strictEqual(masked.status, 404);
		});
	});
});
