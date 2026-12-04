/**
 * Every cell factory that consults the contribution authorizer takes
 * `authorize_contribution` as a required, nullable dependency: a factory
 * built without naming it would create and edit with no review, so leaving
 * it out is a type error (`gro check`'s typecheck holds the
 * `@ts-expect-error` lines) rather than a quiet bypass.
 *
 * @module
 */

import { test, assert } from 'vitest';

import { create_all_cell_actions } from '#lib/auth/all_cell_actions.ts';
import { create_cell_actions } from '#lib/auth/cell_actions.ts';
import { create_cell_field_actions } from '#lib/auth/cell_field_actions.ts';
import { create_cell_item_actions } from '#lib/auth/cell_item_actions.ts';
import { create_cell_proposal_actions } from '#lib/auth/cell_proposal_actions.ts';
import { create_role_registry } from '#lib/auth/role_schema.ts';
import { create_stub_app_deps } from '#lib/testing/stubs.ts';

test('the cell factories refuse a deps with no authorize_contribution', () => {
	const { log, audit } = create_stub_app_deps();
	const roles = create_role_registry([]);
	const named = { log, audit, authorize_contribution: undefined };
	const pairs: Array<[without: Array<unknown>, with_it: Array<unknown>]> = [
		[
			// @ts-expect-error — `authorize_contribution` is required (`undefined` when none is mounted)
			create_cell_actions({ log, audit }, { roles }),
			create_cell_actions(named, { roles })
		],
		[
			// @ts-expect-error — `authorize_contribution` is required (`undefined` when none is mounted)
			create_cell_proposal_actions({ log, audit }, { roles }),
			create_cell_proposal_actions(named, { roles })
		],
		[
			// @ts-expect-error — `authorize_contribution` is required (`undefined` when none is mounted)
			create_cell_field_actions({ log, audit }),
			create_cell_field_actions(named)
		],
		[
			// @ts-expect-error — `authorize_contribution` is required (`undefined` when none is mounted)
			create_cell_item_actions({ log, audit }),
			create_cell_item_actions(named)
		],
		[
			// @ts-expect-error — `authorize_contribution` is required (`undefined` when none is mounted)
			create_all_cell_actions({ log, audit }, { roles }),
			create_all_cell_actions(named, { roles })
		]
	];
	for (const [without, with_it] of pairs) assert.strictEqual(without.length, with_it.length);
});
