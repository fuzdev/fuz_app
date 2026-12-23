/**
 * Slot verbs over a hidden child — `cell_member_move` reaches exactly the
 * slots the forward `cell_member_list` shows the caller.
 *
 * An editor of a parent owns its lists, not the children they name. A slot
 * whose child the caller can't view (or whose child is tombstoned) answers a
 * move exactly as an empty slot does — the 404 `cell_member` — including when
 * moved onto a taken position, since the view check sits in the move's one
 * statement. The accepted occupancy answers are pinned too: deleting a hidden
 * edge answers `removed: true`, and a hidden occupant refuses
 * `cell_member_position_taken`.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { fractional_indices_between } from '@fuzdev/fuz_util/fractional_index.ts';

import { cell_delete_action_spec } from '#lib/auth/cell_action_specs.ts';
import {
	cell_member_insert_action_spec,
	cell_member_move_action_spec,
	cell_member_remove_action_spec,
	cell_member_list_action_spec,
	type CellMemberPosition
} from '#lib/auth/cell_member_action_specs.ts';
import {
	cell_field_set_action_spec,
	cell_field_remove_action_spec,
	type CellFieldName
} from '#lib/auth/cell_field_action_specs.ts';
import { cell_grant_create_action_spec } from '#lib/auth/cell_grant_action_specs.ts';
import { query_audit_log_list } from '#lib/auth/audit_log_queries.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import type { Db } from '#lib/db/db.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { TestApp, TestAccount } from '#lib/testing/test_app.ts';
import { create_cell_test_app, create_cell, call } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

interface HiddenSlotWorld {
	app: TestApp;
	/** Holds an editor grant on `parent`; can't view `hidden`. */
	editor: TestAccount;
	/** Owns `hidden` and holds an editor grant on `parent`. */
	insider: TestAccount;
	parent: Uuid;
	hidden: Uuid;
	visible: Uuid;
	/** `visible`'s slot. */
	pos_visible: CellMemberPosition;
	/** `hidden`'s slot. */
	pos_hidden: CellMemberPosition;
	/** A slot nothing occupies. */
	pos_empty: CellMemberPosition;
	/** A free destination. */
	pos_free: CellMemberPosition;
}

/**
 * Parent `P` owned by an owner; `editor` and `insider` hold editor grants on
 * `P`. `insider` links its own private child `hidden` into `P`, beside a
 * public child `visible`, as a member and a field.
 */
const create_hidden_slot_world = async (get_db: () => Db): Promise<HiddenSlotWorld> => {
	const app = await create_cell_test_app(get_db);
	const owner = await app.create_account({ username: 'slot_owner' });
	const editor = await app.create_account({ username: 'slot_editor' });
	const insider = await app.create_account({ username: 'slot_insider' });
	const owner_h = owner.create_session_headers();
	const { id: parent } = await create_cell(app, { kind: 'collection', data: {}, headers: owner_h });
	for (const grantee of [editor, insider]) {
		const g = await call(
			app,
			cell_grant_create_action_spec,
			{
				cell_id: parent,
				level: 'editor',
				principal: { kind: 'actor', actor_id: grantee.actor.id }
			},
			owner_h
		);
		assert.ok(g.ok, JSON.stringify(g));
	}
	const insider_h = insider.create_session_headers();
	const { id: hidden } = await create_cell(app, { kind: 'note', data: {}, headers: insider_h });
	const { id: visible } = await create_cell(app, {
		kind: 'note',
		data: {},
		visibility: 'public',
		headers: owner_h
	});
	const [pos_visible, pos_hidden, pos_empty, pos_free] = fractional_indices_between(
		null,
		null,
		4
	) as Array<CellMemberPosition>;
	for (const [member_id, position] of [
		[visible, pos_visible!],
		[hidden, pos_hidden!]
	] as const) {
		const ins = await call(
			app,
			cell_member_insert_action_spec,
			{ list_id: parent, member_id, position },
			insider_h
		);
		assert.ok(ins.ok, JSON.stringify(ins));
	}
	const f = await call(
		app,
		cell_field_set_action_spec,
		{ source_id: parent, name: 'hidden_link' as CellFieldName, target_id: hidden },
		insider_h
	);
	assert.ok(f.ok, JSON.stringify(f));
	return {
		app,
		editor,
		insider,
		parent,
		hidden,
		visible,
		pos_visible: pos_visible!,
		pos_hidden: pos_hidden!,
		pos_empty: pos_empty!,
		pos_free: pos_free!
	};
};

const move = (
	w: HiddenSlotWorld,
	position: CellMemberPosition,
	new_position: CellMemberPosition,
	headers: Record<string, string>
) =>
	call(w.app, cell_member_move_action_spec, { list_id: w.parent, position, new_position }, headers);

/** Every slot of `parent`, as the keeper (a global admin) lists it. */
const slots = async (w: HiddenSlotWorld): Promise<Array<[string, string]>> => {
	const listed = await call(
		w.app,
		cell_member_list_action_spec,
		{ list_id: w.parent },
		w.app.create_session_headers()
	);
	assert.ok(listed.ok, JSON.stringify(listed));
	return listed.result.items.map((i) => [i.position, i.member_id]);
};

/** The refusal an empty slot answers. */
const EMPTY_SLOT_ERROR = {
	code: JSONRPC_ERROR_CODES.not_found,
	message: 'cell_member not found',
	data: { reason: 'cell_not_found' }
};

describe_db('cell_member_move over a hidden child slot', (get_db) => {
	test('a hidden-child slot answers a move exactly as an empty slot, onto a free or a taken position', async () => {
		const w = await create_hidden_slot_world(get_db);
		const editor_h = w.editor.create_session_headers();
		const before = await slots(w);

		const empty_free = await move(w, w.pos_empty, w.pos_free, editor_h);
		const hidden_free = await move(w, w.pos_hidden, w.pos_free, editor_h);
		const empty_taken = await move(w, w.pos_empty, w.pos_visible, editor_h);
		const hidden_taken = await move(w, w.pos_hidden, w.pos_visible, editor_h);
		for (const r of [empty_free, hidden_free, empty_taken, hidden_taken]) {
			assert.ok(!r.ok, 'a move of an unlisted slot succeeded');
			assert.strictEqual(r.status, empty_free.status);
			assert.deepStrictEqual(r.error, EMPTY_SLOT_ERROR);
		}
		assert.strictEqual(empty_free.status, 404);

		assert.deepStrictEqual(await slots(w), before, 'a refused move changed a slot');
		const audit = await query_audit_log_list({ db: get_db() }, { event_type: 'cell_member_move' });
		assert.strictEqual(audit.length, 0, 'a refused move wrote an audit row');
	});

	test('a tombstoned-child slot answers as an empty slot, to its owner and an admin too', async () => {
		const w = await create_hidden_slot_world(get_db);
		const insider_h = w.insider.create_session_headers();
		const del = await call(w.app, cell_delete_action_spec, { cell_id: w.hidden }, insider_h);
		assert.ok(del.ok, JSON.stringify(del));

		for (const h of [
			w.insider.create_session_headers(),
			w.editor.create_session_headers(),
			w.app.create_session_headers()
		]) {
			const free = await move(w, w.pos_hidden, w.pos_free, h);
			const taken = await move(w, w.pos_hidden, w.pos_visible, h);
			for (const r of [free, taken]) {
				assert.ok(!r.ok, 'a tombstoned-child slot moved');
				assert.strictEqual(r.status, 404);
				assert.deepStrictEqual(r.error, EMPTY_SLOT_ERROR);
			}
		}
	});

	test('a caller who can view the child moves it, and so does an admin', async () => {
		const w = await create_hidden_slot_world(get_db);
		const moved = await move(w, w.pos_hidden, w.pos_free, w.insider.create_session_headers());
		assert.ok(moved.ok, JSON.stringify(moved));
		assert.strictEqual(moved.result.member.member_id, w.hidden);
		assert.strictEqual(moved.result.member.position, w.pos_free);

		const back = await move(w, w.pos_free, w.pos_hidden, w.app.create_session_headers());
		assert.ok(back.ok, JSON.stringify(back));
		assert.strictEqual(back.result.member.member_id, w.hidden);

		// a viewable child onto the hidden child's taken slot is still a collision
		const taken = await move(w, w.pos_visible, w.pos_hidden, w.insider.create_session_headers());
		assert.ok(!taken.ok);
		assert.strictEqual(error_reason(taken), 'cell_member_position_taken');
	});

	test('accepted: a hidden occupant refuses position_taken, and a hidden edge deletes', async () => {
		const w = await create_hidden_slot_world(get_db);
		const editor_h = w.editor.create_session_headers();

		const taken = await move(w, w.pos_visible, w.pos_hidden, editor_h);
		assert.ok(!taken.ok, 'a move onto a hidden occupant succeeded');
		assert.strictEqual(error_reason(taken), 'cell_member_position_taken');

		const item_del = await call(
			w.app,
			cell_member_remove_action_spec,
			{ list_id: w.parent, position: w.pos_hidden },
			editor_h
		);
		assert.ok(item_del.ok, JSON.stringify(item_del));
		assert.strictEqual(item_del.result.removed, true);

		const field_del = await call(
			w.app,
			cell_field_remove_action_spec,
			{ source_id: w.parent, name: 'hidden_link' as CellFieldName },
			editor_h
		);
		assert.ok(field_del.ok, JSON.stringify(field_del));
		assert.strictEqual(field_del.result.removed, true);

		assert.deepStrictEqual(await slots(w), [[w.pos_visible, w.visible]]);
	});
});
