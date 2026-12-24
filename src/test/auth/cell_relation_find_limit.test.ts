/**
 * Tests for the relation-find page bound — `CellRelationFindLimit` and the
 * `limit` input of `cell_field_find` / `cell_item_find`.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { is } from '@fuzdev/fuz_schema/schema.ts';

import {
	CELL_RELATION_FIND_LIMIT_DEFAULT,
	CELL_RELATION_FIND_LIMIT_MAX,
	CellRelationFindLimit
} from '#lib/auth/cell_relation_find_limit.ts';
import { CellFieldFindInput } from '#lib/auth/cell_field_action_specs.ts';
import { CellItemFindInput } from '#lib/auth/cell_item_action_specs.ts';

const ID = '3f8a1c2e-1234-4abc-9def-0123456789ab';

describe('CellRelationFindLimit', () => {
	test('the default page sits within the cap', () => {
		assert.ok(CELL_RELATION_FIND_LIMIT_DEFAULT >= 1);
		assert.ok(CELL_RELATION_FIND_LIMIT_DEFAULT <= CELL_RELATION_FIND_LIMIT_MAX);
	});

	test('admits omitted and 1 through the cap', () => {
		for (const ok of [
			undefined,
			1,
			CELL_RELATION_FIND_LIMIT_DEFAULT,
			CELL_RELATION_FIND_LIMIT_MAX
		]) {
			assert.ok(is(CellRelationFindLimit, ok), String(ok));
		}
	});

	test('refuses zero, negatives, fractions, and past the cap', () => {
		for (const bad of [0, -1, 1.5, CELL_RELATION_FIND_LIMIT_MAX + 1, null, '5']) {
			assert.ok(!is(CellRelationFindLimit, bad), String(bad));
		}
	});

	test('both find inputs bound limit the same way, either direction', () => {
		for (const [schema, keys] of [
			[CellFieldFindInput, ['source_id', 'target_id']],
			[CellItemFindInput, ['list_id', 'item_id']]
		] as const) {
			for (const key of keys) {
				assert.ok(is(schema, { [key]: ID, limit: CELL_RELATION_FIND_LIMIT_MAX }));
				assert.ok(!is(schema, { [key]: ID, limit: CELL_RELATION_FIND_LIMIT_MAX + 1 }));
				assert.ok(!is(schema, { [key]: ID, limit: 0 }));
			}
		}
	});
});
