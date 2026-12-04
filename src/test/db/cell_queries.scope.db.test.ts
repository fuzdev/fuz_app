/**
 * The cell-backed scope kind: `query_cell_live_of_kind` and the
 * `create_cell_scope_exists` resolver over it — a scope exists while its cell
 * is live and of the kind's `cell.kind`. Twin of the Rust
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
import { create_cell_scope_exists } from '#lib/auth/grant_scope.ts';
import { create_uuid } from '#lib/primitive_schemas.ts';
import { describe_db } from '../cell_db_fixture.ts';

describe_db('cell scope', (get_db) => {
	test('a live cell of the kind is a scope; another kind, a tombstone, or no cell is not', async () => {
		const deps = { db: get_db() };
		const exists = create_cell_scope_exists('space');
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
});
