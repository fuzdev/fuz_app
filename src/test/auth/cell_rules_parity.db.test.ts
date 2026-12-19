/**
 * In-process legs of the cell-rules parity suite, `describe_cell_rules_cross_tests`.
 *
 * Two legs, each over the full cell mount of `create_cell_parity_setup`:
 *
 * - **no create authorizer**, as a consumer's backend without one, under
 *   `in_process_capabilities`;
 * - **the reference spines' test authorizer** (`test_cell_gated_create_authorize`,
 *   which the spine binaries and the Rust stub mount beside every cell suite),
 *   declaring `cell_gated_create`.
 *
 * The cases run in both, as consumers run them without an authorizer and the
 * reference spines with one. Each leg closes with `check_declared_skips`, so a
 * skip its declarations don't explain fails the leg.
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
import { check_declared_skips } from '#lib/testing/cross_backend/declared_skips.ts';

import {
	cell_gated_parity_rpc_endpoints,
	create_cell_parity_setup
} from './cell_parity_helpers.ts';

const holder = [{ username: CELL_ROLE_HOLDER_USERNAME, roles: [CELL_EDITOR_ROLE] }];

describe('no create authorizer', () => {
	const capabilities = in_process_capabilities;
	describe_cell_rules_cross_tests({
		setup_test: create_cell_parity_setup(holder),
		capabilities
	});
	check_declared_skips({}, { expected_capability_skips: {}, capabilities });
});

describe('the test create authorizer', () => {
	const capabilities = { ...in_process_capabilities, cell_gated_create: true };
	describe_cell_rules_cross_tests({
		setup_test: create_cell_parity_setup(holder, cell_gated_parity_rpc_endpoints),
		capabilities
	});
	check_declared_skips({}, { expected_capability_skips: {}, capabilities });
});
