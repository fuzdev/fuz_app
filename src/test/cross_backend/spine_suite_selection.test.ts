import { assert, describe, test } from 'vitest';

import { SUITE_NAMES } from '#lib/testing/cross_backend/spine_suites.ts';

import { read_spine_suite_selection, SPINE_SUITE_SELECTIONS } from './spine_suite_selection.ts';

describe('read_spine_suite_selection', () => {
	test('unset runs every suite', () => {
		assert.strictEqual(read_spine_suite_selection(undefined), null);
	});

	test('cell selects every cell_* suite, fact_serving and the id seeding cases, and nothing else', () => {
		const selection = read_spine_suite_selection('cell');
		assert.ok(selection);
		const selected: ReadonlySet<string> = new Set(selection.names);
		assert.strictEqual(selected.size, selection.names.length, 'no suite named twice');
		for (const name of SUITE_NAMES) {
			if (name.startsWith('cell_')) assert.ok(selected.has(name), `missing ${name}`);
		}
		assert.include(SUITE_NAMES, 'fact_serving');
		assert.ok(selected.has('fact_serving'), 'missing fact_serving');
		for (const name of selected) {
			assert.ok(
				name.startsWith('cell_') || name === 'fact_serving',
				`unexpected ${name} in the cell selection`
			);
		}
		assert.ok(selected.has('cell_review'), "the steward and review-gate cases are cell_review's");
		assert.ok(selection.id_seeding);
	});

	test('an unknown or empty value throws', () => {
		for (const value of ['cells', '', 'Cell', 'toString', '__proto__']) {
			assert.throws(() => read_spine_suite_selection(value), /unknown selection/);
		}
	});

	test('every selection names at least one suite, each a registry name', () => {
		for (const [key, selection] of Object.entries(SPINE_SUITE_SELECTIONS)) {
			assert.ok(selection.names.length > 0, key);
			for (const name of selection.names) assert.include(SUITE_NAMES, name);
		}
	});
});
