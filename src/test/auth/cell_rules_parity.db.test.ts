/**
 * In-process legs of the cell-rules parity suite, `describe_cell_rules_cross_tests`.
 *
 * Two legs, each over the full cell mount of `create_cell_parity_setup`:
 *
 * - **no contribution authorizer**, as a consumer's backend without one, under
 *   `in_process_capabilities` — the proposal case skips (`cell_gated_create`);
 * - **the reference spines' test authorizer** (`test_cell_gated_create_authorize`,
 *   which the spine binaries and the Rust stub mount beside every cell suite),
 *   declaring `cell_gated_create`, so the proposal case runs in-process too.
 *
 * The plain cases run in both: one leg can't hold them without an authorizer
 * and the gated ones with one, and the reference spines run them with it. The
 * gated leg is the in-process killer of the steward and far-end cases, which
 * otherwise run only cross-process. Neither leg serves facts (the parity mount
 * has no fact route or `_testing_put_fact`), so both declare `fact_serving`
 * off, and the steward case on `cell_list`'s `ref` filter runs cross-process
 * only. Each leg closes with `check_declared_skips`, so a skip its declarations
 * don't explain fails the leg, and the authorizer leg also fails a skip for
 * want of `cell_gated_create`, which as a reference policy needs no declaration.
 *
 * @module
 */

import { assert, describe, test, type RunnerTask } from 'vitest';

import { in_process_capabilities } from '#lib/testing/cross_backend/capabilities.ts';
import {
	CELL_EDITOR_ROLE,
	CELL_ROLE_HOLDER_USERNAME
} from '#lib/testing/cross_backend/cell_grant_role.ts';
import { describe_cell_rules_cross_tests } from '#lib/testing/cross_backend/cell_rules.ts';
import {
	check_declared_skips,
	read_gated_skip
} from '#lib/testing/cross_backend/declared_skips.ts';

import {
	cell_gated_parity_rpc_endpoints,
	create_cell_parity_setup
} from './cell_parity_helpers.ts';

const holder = [{ username: CELL_ROLE_HOLDER_USERNAME, roles: [CELL_EDITOR_ROLE] }];

// neither leg serves facts; every other skip a leg's capabilities cause is
// owed a declaration here, so a flag flipped by mistake fails the leg's check
const expected_capability_skips = {
	fact_serving: 'the parity mount has no fact route or `_testing_put_fact`'
};

/** The flags the gated skips under `task` lack, each once. */
const missing_flags = (task: RunnerTask, out: Set<string> = new Set()): Set<string> => {
	if (task.type === 'suite') for (const child of task.tasks) missing_flags(child, out);
	else for (const flag of read_gated_skip(task)?.missing ?? []) out.add(flag);
	return out;
};

describe('no contribution authorizer', () => {
	const capabilities = { ...in_process_capabilities, fact_serving: false };
	describe_cell_rules_cross_tests({
		setup_test: create_cell_parity_setup(holder),
		capabilities
	});
	check_declared_skips({}, { expected_capability_skips, capabilities });
});

describe('the test contribution authorizer', () => {
	const capabilities = { ...in_process_capabilities, cell_gated_create: true, fact_serving: false };
	describe_cell_rules_cross_tests({
		setup_test: create_cell_parity_setup(holder, cell_gated_parity_rpc_endpoints),
		capabilities
	});
	check_declared_skips({}, { expected_capability_skips, capabilities });
	// a reference policy's skip needs no declaration, so the check above can't
	// see this leg lose the one flag it exists for
	test('no case skips for want of the test authorizer', (ctx) => {
		const suite = ctx.task.suite;
		assert.ok(suite, 'the check runs inside its leg');
		assert.notInclude([...missing_flags(suite)], 'cell_gated_create');
	});
});
