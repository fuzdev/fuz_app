/**
 * The cell authz admin bypass is the **global** `admin` grant: a scoped
 * `admin` row — legacy data, since no grant path mints one (builtin roles are
 * global-only) — views, edits, and manages nothing it couldn't without it, and
 * reviews no root, not even the one it is scoped to (`docs/security.md`
 * § Authorization: "An `admin` grant at a scope is not a global `admin`", and a
 * root's reviewers are its manager, "a global admin or its owner", and its
 * moderators).
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import type { Uuid } from '#lib/primitive_schemas.ts';

import {
	can_edit_cell,
	can_manage_cell,
	can_steward_cell,
	can_view_cell,
	root_reviewer
} from '#lib/auth/cell_authorize.ts';
import { create_role_registry, ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_cell_scope_kind } from '#lib/auth/grant_scope.ts';
import type { CellRow } from '#lib/db/cell_queries.ts';
import type { CellVisibility } from '#lib/auth/cell_action_specs.ts';
import { create_test_context } from '#lib/testing/entities.ts';

const OWNER = '22222222-2222-4222-8222-222222222222' as Uuid;
const CELL_ID = '33333333-3333-4333-8333-333333333333' as Uuid;
const ROOT_ID = '44444444-4444-4444-8444-444444444444' as Uuid;

/** A registry with a moderator role, so the review arms have one to read. */
const roles = create_role_registry(
	[{ name: 'moderator', scope_authority: 'moderator', applicable_scope_kinds: ['space'] }],
	{ scope_kinds: create_scope_kind_registry({ space: create_cell_scope_kind('space') }) }
);

const cell = (visibility: CellVisibility, created_by: Uuid | null): CellRow => ({
	id: CELL_ID,
	data: {},
	kind: 'note',
	visibility,
	path: null,
	refs: null,
	parent_id: null,
	root_id: null,
	review_state: null,
	revision: 0,
	policy: null,
	created_at: '2026-01-01T00:00:00Z',
	updated_at: null,
	deleted_at: null,
	created_by,
	updated_by: null,
	grant_count: 0
});

const scoped_admin = () =>
	create_test_context([{ role: ROLE_ADMIN, scope_kind: 'space', scope_id: CELL_ID }]);

describe('cell authz admin bypass is global-only', () => {
	test('a scoped admin gets no bypass on view / edit / manage', () => {
		const auth = scoped_admin();
		const private_cell = cell('private', OWNER);
		assert.isFalse(can_view_cell(auth, private_cell, []));
		assert.isFalse(can_edit_cell(auth, private_cell, []));
		assert.isFalse(can_manage_cell(auth, private_cell));
		// The system-origin guard holds too: a NULL `created_by` cell stays
		// global-admin-only for edit.
		assert.isFalse(can_edit_cell(auth, cell('public', null), []));
	});

	test('the global admin grant bypasses every tier', () => {
		const auth = create_test_context([{ role: ROLE_ADMIN }]);
		const private_cell = cell('private', OWNER);
		assert.isTrue(can_view_cell(auth, private_cell, []));
		assert.isTrue(can_edit_cell(auth, private_cell, []));
		assert.isTrue(can_manage_cell(auth, private_cell));
		assert.isTrue(can_edit_cell(auth, cell('public', null), []));
	});

	test('a scoped admin at a root is no reviewer of it', () => {
		const auth = create_test_context([
			{ role: ROLE_ADMIN, scope_kind: 'space', scope_id: ROOT_ID }
		]);
		const root: CellRow = { ...cell('public', OWNER), id: ROOT_ID };
		const moderator = create_test_context([
			{ role: 'moderator', scope_kind: 'space', scope_id: ROOT_ID }
		]);
		assert.isNull(root_reviewer(auth, root, roles), 'not its manager, nor a moderator');
		for (const review_state of ['pending', 'rejected']) {
			const contribution: CellRow = {
				...cell('private', OWNER),
				root_id: ROOT_ID,
				parent_id: ROOT_ID,
				review_state
			};
			assert.isFalse(can_steward_cell(auth, contribution, root, roles), review_state);
			// the control: a moderator at the root stewards it
			assert.isTrue(
				can_steward_cell(moderator, contribution, root, roles),
				`${review_state}: control`
			);
		}
		// the control: a global admin manages the root
		const admin = create_test_context([{ role: ROLE_ADMIN }]);
		assert.strictEqual(root_reviewer(admin, root, roles), 'manager');
	});
});
