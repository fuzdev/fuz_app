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
 * only.
 *
 * @module
 */

import { describe } from 'vitest';

import { in_process_capabilities } from '#lib/testing/cross_backend/capabilities.ts';
import {
	CELL_EDITOR_ROLE,
	CELL_ROLE_HOLDER_USERNAME
} from '#lib/testing/cross_backend/cell_grant_role.ts';
import { describe_cell_rules_cross_tests } from '#lib/testing/cross_backend/cell_rules.ts';

import {
	cell_gated_parity_rpc_endpoints,
	create_cell_parity_setup
} from './cell_parity_helpers.ts';

const holder = [{ username: CELL_ROLE_HOLDER_USERNAME, roles: [CELL_EDITOR_ROLE] }];

describe('no contribution authorizer', () => {
	describe_cell_rules_cross_tests({
		setup_test: create_cell_parity_setup(holder),
		capabilities: { ...in_process_capabilities, fact_serving: false }
	});
});

describe('the test contribution authorizer', () => {
	describe_cell_rules_cross_tests({
		setup_test: create_cell_parity_setup(holder, cell_gated_parity_rpc_endpoints),
		capabilities: { ...in_process_capabilities, cell_gated_create: true, fact_serving: false }
	});
});
