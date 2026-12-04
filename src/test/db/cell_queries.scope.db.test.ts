/**
 * The cell-backed scope kind: `query_cell_live_of_kind` and the
 * `create_cell_scope_kind` metadata over it — a scope exists while its cell
 * is live and of the kind's `cell.kind`, and `cell_kind_is_scope` reads the
 * kind's `cell_kind`. Twin of the Rust
 * `fuz_cell::cell_scope` tests.
 *
 * @module
 */

import { assert, test } from 'vitest';

import {
	query_cell_create,
	query_cell_delete,
	query_cell_live_of_kind
} from '#lib/db/cell_queries.ts';
import { cell_kind_is_scope, create_cell_scope_kind } from '#lib/auth/grant_scope.ts';
import { create_role_registry } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_uuid } from '#lib/primitive_schemas.ts';
import { describe_db } from '../cell_db_fixture.ts';

describe_db('cell scope', (get_db) => {
	test('a live cell of the kind is a scope; another kind, a tombstone, or no cell is not', async () => {
		const deps = { db: get_db() };
		const { exists } = create_cell_scope_kind('space');
		const space = await query_cell_create(deps, { data: {}, kind: 'space' });
		const note = await query_cell_create(deps, { data: {}, kind: 'note' });
		const unkinded = await query_cell_create(deps, { data: {} });
		assert.strictEqual(await exists(deps, space.id), true);
		assert.strictEqual(await query_cell_live_of_kind(deps, space.id, 'space'), true);
		assert.strictEqual(await exists(deps, note.id), false, 'another kind');
		assert.strictEqual(await exists(deps, unkinded.id), false, 'no kind');
		assert.strictEqual(await exists(deps, create_uuid()), false, 'no cell');
		await query_cell_delete(deps, space.id);
		assert.strictEqual(await exists(deps, space.id), false, 'a soft-deleted cell');
	});

	test('a cell-backed kind names its cell kind; a hand-written `exists` names none', () => {
		const meta = create_cell_scope_kind('space', { description: 'A space.' });
		assert.strictEqual(meta.cell_kind, 'space');
		assert.strictEqual(meta.description, 'A space.');
		const roles = create_role_registry([], {
			scope_kinds: create_scope_kind_registry({
				space: create_cell_scope_kind('space'),
				classroom: { exists: async () => true }
			})
		});
		assert.strictEqual(cell_kind_is_scope(roles, 'space'), true);
		assert.strictEqual(cell_kind_is_scope(roles, 'classroom'), false, 'no cell_kind');
		assert.strictEqual(cell_kind_is_scope(roles, 'note'), false, 'no kind names it');
	});
});
