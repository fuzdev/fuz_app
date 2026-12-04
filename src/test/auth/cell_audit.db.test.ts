/**
 * Cell audit coverage — the second-pass gap left by the focused checklist.
 *
 * - emission: each mutation verb writes its registered audit event with the
 *   expected envelope shape.
 * - completeness: the set of event types actually emitted equals the
 *   `cell_audit_events` registry keys (no unknown-event drift, no dead
 *   registry entries).
 * - idempotent no-op deletes (`cell_field_delete` / `cell_item_delete` with
 *   no matching row) emit nothing.
 * - `cell_audit_list` REGRESSION: manage-tier gate (admin / owner only) —
 *   viewers, editors, and any authed caller on a public cell get the
 *   IDOR-mask 404; the wire shape carries no `ip`.
 * - `cell_audit_list` relation keys: a cell named only as a relation event's
 *   `target_id` / `child_id` / `new_id` still reaches its own timeline, so
 *   `CELL_AUDIT_METADATA_KEYS` can't lose a key silently.
 * - `cell_audit_list` paging: `seq_before` walks every row with no gap or
 *   duplicate, a flood of newer rows hides no older one, and the bounds on
 *   `limit` / `seq_before` refuse with `invalid_params` before the manage gate.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { is } from '@fuzdev/fuz_schema/schema.ts';

import {
	cell_create_action_spec,
	cell_update_action_spec,
	cell_delete_action_spec,
	cell_clone_action_spec,
	cell_review_action_spec,
	cell_proposal_review_action_spec,
	cell_proposal_withdraw_action_spec,
	cell_policy_set_action_spec,
	ERROR_CELL_NOT_FOUND
} from '#lib/auth/cell_action_specs.ts';
import {
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec
} from '#lib/auth/cell_grant_action_specs.ts';
import {
	cell_field_set_action_spec,
	cell_field_delete_action_spec,
	type CellFieldName
} from '#lib/auth/cell_field_action_specs.ts';
import {
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	cell_item_delete_action_spec,
	type CellItemPosition
} from '#lib/auth/cell_item_action_specs.ts';
import {
	cell_audit_list_action_spec,
	CELL_AUDIT_LIST_LIMIT_DEFAULT,
	CELL_AUDIT_LIST_LIMIT_MAX,
	CellAuditEventJson
} from '#lib/auth/cell_audit_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { cell_audit_events } from '#lib/auth/cell_audit_events.ts';
import { query_audit_log_list } from '#lib/auth/audit_log_queries.ts';
import { fractional_index_between } from '@fuzdev/fuz_util/fractional_index.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { create_cell_test_app, create_cell, call } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';
import type { Db } from '#lib/db/db.ts';
import { query_cell_proposal_open } from '#lib/db/cell_proposal_queries.ts';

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

			// cell_field_set + cell_field_delete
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
						cell_field_delete_action_spec,
						{ source_id: parent, name: 'link' as CellFieldName },
						h
					)
				).ok
			);

			// cell_item_insert + cell_item_move + cell_item_delete
			const pos1 = fractional_index_between(null, null) as CellItemPosition;
			assert.ok(
				(
					await call(
						app,
						cell_item_insert_action_spec,
						{ parent_id: parent, child_id: child_a, position: pos1 },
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
						{ parent_id: parent, position: pos1, new_position: pos2 },
						h
					)
				).ok
			);
			assert.ok(
				(await call(app, cell_item_delete_action_spec, { parent_id: parent, position: pos2 }, h)).ok
			);

			// cell_clone
			assert.ok((await call(app, cell_clone_action_spec, { source_id: parent }, h)).ok);

			// cell_review — create a contribution under `parent` (the owner owns
			// `parent`, so it manages the governing root), then review it. No
			// authorizer is mounted in-process, so the contribution is born
			// unreviewed; the marker is set to `pending` directly (the verb decides
			// only a pending contribution), and the decision emits the event the
			// completeness check counts.
			const contribution = await call(
				app,
				cell_create_action_spec,
				{ kind: 'post', data: {}, parent_id: parent },
				h
			);
			assert.ok(contribution.ok, JSON.stringify(contribution));
			await get_db().query(`UPDATE cell SET review_state = 'pending' WHERE id = $1`, [
				contribution.result.cell.id
			]);
			assert.ok(
				(
					await call(
						app,
						cell_review_action_spec,
						{ cell_id: contribution.result.cell.id, verdict: 'admit', expected_revision: 0 },
						h
					)
				).ok
			);

			// cell_proposal_withdraw / cell_proposal_review — no authorizer is
			// mounted, so nothing stages; the contribution's owner opens the
			// proposals directly, withdraws one, and (managing the root) rejects
			// the other.
			const contribution_id = contribution.result.cell.id;
			const owner_actor = contribution.result.cell.created_by!;
			const open_proposal = async () =>
				query_cell_proposal_open(
					{ db: get_db() },
					{
						cell_id: contribution_id,
						root_id: parent,
						created_by: owner_actor,
						base_revision: 0,
						op: { op: 'cell_update', input: { data: { label: 'staged' } } }
					}
				);
			const withdrawn = await open_proposal();
			assert.ok(
				(await call(app, cell_proposal_withdraw_action_spec, { proposal_id: withdrawn.id }, h)).ok
			);
			const reviewed = await open_proposal();
			assert.ok(
				(
					await call(
						app,
						cell_proposal_review_action_spec,
						{ proposal_id: reviewed.id, verdict: 'reject', expected_revision: 0 },
						h
					)
				).ok
			);

			// cell_policy_set — clearing needs no authorizer (a non-null policy
			// would, and none is mounted here).
			assert.ok(
				(await call(app, cell_policy_set_action_spec, { cell_id: parent, policy: null }, h)).ok
			);

			// cell_delete
			assert.ok((await call(app, cell_delete_action_spec, { cell_id: child_b }, h)).ok);

			const rows = await query_audit_log_list({ db: get_db() }, { limit: 200 });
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

		test('a no-op field/item delete emits no audit event', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'au_noop' });
			const h = owner.create_session_headers();
			const { id } = await create_cell(app, { kind: 'note', data: {}, headers: h });

			// Delete a field / item slot that was never set — idempotent ok,
			// `deleted: false`, and crucially no audit row.
			const fd = await call(
				app,
				cell_field_delete_action_spec,
				{ source_id: id, name: 'absent' as CellFieldName },
				h
			);
			assert.ok(fd.ok && !fd.result.deleted, JSON.stringify(fd));
			const id_pos = fractional_index_between(null, null) as CellItemPosition;
			const itd = await call(
				app,
				cell_item_delete_action_spec,
				{ parent_id: id, position: id_pos },
				h
			);
			assert.ok(itd.ok && !itd.result.deleted, JSON.stringify(itd));

			const rows = await query_audit_log_list({ db: get_db() }, { limit: 50 });
			const types = rows.map((r) => r.event_type);
			assert.ok(!types.includes('cell_field_delete'), 'no field-delete event');
			assert.ok(!types.includes('cell_item_delete'), 'no item-delete event');
		});
	});

	describe('cell_audit_list manage-tier gate (regression)', () => {
		test('owner + admin read the timeline; viewer / editor / public-stranger 404', async () => {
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

			// Owner: allowed, timeline populated (the create + the two grants).
			const as_owner = await call(
				app,
				cell_audit_list_action_spec,
				{ cell_id: id },
				owner.create_session_headers()
			);
			assert.ok(as_owner.ok, JSON.stringify(as_owner));
			assert.ok(as_owner.result.events.length > 0);
			// Wire shape carries no `ip` (PII dropped) — strict parse + key check.
			for (const ev of as_owner.result.events) {
				assert.ok(is(CellAuditEventJson, ev), JSON.stringify(ev));
				assert.ok(!('ip' in ev), 'no ip on the wire');
			}

			// Admin: allowed.
			assert.ok(
				(
					await call(
						app,
						cell_audit_list_action_spec,
						{ cell_id: id },
						admin.create_session_headers()
					)
				).ok
			);

			// Viewer + editor: IDOR-mask 404 (manage tier only).
			for (const acct of [viewer, editor]) {
				const res = await call(
					app,
					cell_audit_list_action_spec,
					{ cell_id: id },
					acct.create_session_headers()
				);
				assert.ok(!res.ok);
				assert.strictEqual(res.status, 404);
				assert.strictEqual(error_reason(res), ERROR_CELL_NOT_FOUND);
			}
		});

		test('a public cell does not expose its timeline to a non-owner authed caller', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'al_pub_owner' });
			const stranger = await app.create_account({ username: 'al_pub_stranger' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			// Stranger can VIEW the public cell, but the audit timeline is
			// manage-tier — they must not read who-touched-it.
			const res = await call(
				app,
				cell_audit_list_action_spec,
				{ cell_id: id },
				stranger.create_session_headers()
			);
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 404);
		});

		// The timeline matches on six metadata keys, and only `cell_id` is
		// exercised by the tests above — a cell reached solely through a
		// relation event's `target_id` / `child_id` / `new_id` would drop off
		// its own timeline silently if `CELL_AUDIT_METADATA_KEYS` (in
		// `db/cell_audit_queries.ts`) lost a key or an envelope renamed one.
		// This drives the relation verbs on a parent and then reads the
		// *related* cells' timelines, where `cell_id` never names them.
		test('the timeline reaches a cell named only by a relation key', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'al_rel_owner' });
			const h = owner.create_session_headers();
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
			// `cell_item_insert` names `child` as `child_id` only.
			const position = fractional_index_between(null, null) as CellItemPosition;
			assert.ok(
				(
					await call(
						app,
						cell_item_insert_action_spec,
						{ parent_id: parent, child_id: child, position },
						h
					)
				).ok
			);
			// `cell_clone` names the new cell as `new_id` only.
			const cloned = await call(app, cell_clone_action_spec, { source_id: parent }, h);
			assert.ok(cloned.ok, JSON.stringify(cloned));

			const timeline = async (cell_id: Uuid): Promise<Set<string>> => {
				const res = await call(app, cell_audit_list_action_spec, { cell_id }, h);
				assert.ok(res.ok, JSON.stringify(res));
				return new Set(res.result.events.map((e) => e.event_type));
			};

			const child_events = await timeline(child);
			assert.ok(child_events.has('cell_field_set'), 'reached via target_id');
			assert.ok(child_events.has('cell_item_insert'), 'reached via child_id');

			const clone_events = await timeline(cloned.result.cell.id);
			assert.ok(clone_events.has('cell_clone'), 'reached via new_id');

			// `source_id` names the parent on both the field and clone events.
			const parent_events = await timeline(parent);
			assert.ok(parent_events.has('cell_field_set'), 'reached via source_id');
			assert.ok(parent_events.has('cell_clone'), 'reached via source_id');
			// `parent_id` names it on the item event.
			assert.ok(parent_events.has('cell_item_insert'), 'reached via parent_id');
		});
	});
	describe('cell_audit_list paging', () => {
		test('seq_before walks every row once, newest first', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'ap_walk_owner' });
			const h = owner.create_session_headers();
			const { id } = await create_cell(app, { kind: 'note', data: {}, headers: h });
			await flood_audit_rows(get_db(), id, 10);

			const all = await call(
				app,
				cell_audit_list_action_spec,
				{ cell_id: id, limit: CELL_AUDIT_LIST_LIMIT_MAX },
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
					cell_audit_list_action_spec,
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
			const h = owner.create_session_headers();
			const { id } = await create_cell(app, { kind: 'note', data: {}, headers: h });
			const flood = CELL_AUDIT_LIST_LIMIT_MAX + CELL_AUDIT_LIST_LIMIT_DEFAULT;
			await flood_audit_rows(get_db(), id, flood);

			const first = await call(app, cell_audit_list_action_spec, { cell_id: id }, h);
			assert.ok(first.ok, JSON.stringify(first));
			assert.strictEqual(first.result.events.length, CELL_AUDIT_LIST_LIMIT_DEFAULT);
			assert.ok(!first.result.events.some((e) => e.event_type === 'cell_create'));

			const types: Array<string> = [];
			let seq_before: number | undefined;
			for (;;) {
				const page = await call(
					app,
					cell_audit_list_action_spec,
					{ cell_id: id, seq_before, limit: CELL_AUDIT_LIST_LIMIT_MAX },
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
			const h = owner.create_session_headers();
			const { id } = await create_cell(app, { kind: 'note', data: {}, headers: h });

			for (const limit of [1, CELL_AUDIT_LIST_LIMIT_MAX]) {
				const res = await call(app, cell_audit_list_action_spec, { cell_id: id, limit }, h);
				assert.ok(res.ok, JSON.stringify(res));
				assert.ok(res.result.events.length <= limit);
			}
			// The smallest cursor is valid and leaves nothing below it.
			const empty = await call(app, cell_audit_list_action_spec, { cell_id: id, seq_before: 1 }, h);
			assert.ok(empty.ok, JSON.stringify(empty));
			assert.deepStrictEqual(empty.result.events, []);

			const refused: Array<Record<string, unknown>> = [
				{ limit: 0 },
				{ limit: CELL_AUDIT_LIST_LIMIT_MAX + 1 },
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
				// The schema step runs before the manage gate: a stranger is refused
				// the same 400 as the owner, not the 404.
				for (const headers of [h, stranger.create_session_headers()]) {
					const res = await call(
						app,
						cell_audit_list_action_spec,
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
				cell_audit_list_action_spec,
				{ cell_id: id, limit: 1 },
				stranger.create_session_headers()
			);
			assert.ok(!masked.ok);
			assert.strictEqual(masked.status, 404);
		});
	});
});
