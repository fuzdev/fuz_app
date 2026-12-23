/**
 * The gates `describe_cell_relations_cross_tests` puts on its cases: the case
 * that deletes accounts skips on a backend without `account_lifecycle`, and the
 * rest need `cell_relations` alone.
 *
 * @module
 */

import { assert, test, type RunnerTask } from 'vitest';

import { in_process_capabilities } from '#lib/testing/cross_backend/capabilities.ts';
import { describe_cell_relations_cross_tests } from '#lib/testing/cross_backend/cell_relations.ts';
import { read_gated_skip } from '#lib/testing/cross_backend/declared_skips.ts';

import { probe_registration } from '../collection_test_helpers.ts';

const LABEL = 'the suite on a backend without account_lifecycle';

const outcome = probe_registration(LABEL, () => {
	describe_cell_relations_cross_tests({
		setup_test: () => Promise.reject(new Error('no backend')),
		capabilities: { ...in_process_capabilities, account_lifecycle: false }
	});
});

test('only the case that deletes accounts skips without account_lifecycle', (ctx) => {
	assert.isNull(outcome.error);
	const cases: Array<{ name: string; missing: ReadonlyArray<string> | null }> = [];
	const walk = (task: RunnerTask): void => {
		if (task.type === 'test') {
			cases.push({ name: task.name, missing: read_gated_skip(task)?.missing ?? null });
		} else if ('tasks' in task) {
			for (const child of task.tasks) walk(child);
		}
	};
	for (const task of ctx.task.file.tasks) if (task.name === LABEL) walk(task);
	assert.ok(cases.length > 1, 'the suite registered its cases');
	assert.deepStrictEqual(
		cases.filter((c) => c.missing !== null),
		[
			{
				name: 'a grant to a missing or deleted actor is refused 404 actor not found, after the manage mask',
				missing: ['account_lifecycle']
			}
		]
	);
});
