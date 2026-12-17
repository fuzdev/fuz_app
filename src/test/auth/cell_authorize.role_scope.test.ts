/**
 * Role-scope matching in the in-memory predicates, held to the stated cases
 * of `../cell_role_scope_cases.ts`: `can_view_cell` and `can_edit_cell` answer each
 * case's view and edit as written there, and `can_manage_cell` refuses every
 * one, since a grant never gives manage. The SQL forms run the same table in
 * `../db/cell_access_sql.role_scope.db.test.ts`.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { can_edit_cell, can_manage_cell, can_view_cell } from '#lib/auth/cell_authorize.ts';
import type { RequestActorContext } from '#lib/auth/request_context.ts';
import type { CellRow } from '#lib/db/cell_queries.ts';
import type { CellGrantRow } from '#lib/db/cell_grant_queries.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { create_test_context } from '#lib/testing/entities.ts';

import { SCOPE_CASES, type ScopeCase, type ScopeCaseSym } from '../cell_role_scope_cases.ts';

const CALLER = '0a000000-0000-4000-8000-00000000000a' as Uuid;
const OWNER = '0b000000-0000-4000-8000-00000000000b' as Uuid;
const CELL_ID = '0c000000-0000-4000-8000-00000000000c' as Uuid;
const SCOPE_ID: Record<ScopeCaseSym, Uuid> = {
	S: '05000000-0000-4000-8000-000000000005' as Uuid,
	T: '07000000-0000-4000-8000-000000000007' as Uuid
};

const scope_id = (sym: ScopeCaseSym | null): Uuid | null => (sym === null ? null : SCOPE_ID[sym]);

/** The caller, holding the case's role grant, or none. */
const caller = (c: ScopeCase | null): RequestActorContext => {
	const base = create_test_context(
		c === null
			? []
			: [
					{
						actor_id: CALLER,
						role: c.held.role,
						scope_kind: c.held.scope === null ? null : 'space',
						scope_id: scope_id(c.held.scope)
					}
				]
	);
	return { ...base, actor: { ...base.actor, id: CALLER } };
};

/** The case's cell: private, owned by another actor. */
const cell = (c: ScopeCase): CellRow => ({
	id: CELL_ID,
	data: {},
	kind: 'note',
	visibility: 'private',
	path: null,
	refs: null,
	parent_id: null,
	root_id: null,
	review_state: c.review,
	revision: 0,
	policy: null,
	created_at: '2026-01-01T00:00:00Z',
	updated_at: null,
	deleted_at: null,
	created_by: OWNER,
	updated_by: null,
	grant_count: 1
});

const grants = (c: ScopeCase): Array<CellGrantRow> => [
	{
		id: '0d000000-0000-4000-8000-00000000000d' as Uuid,
		cell_id: CELL_ID,
		level: c.grant.level,
		actor_id: null,
		role: c.grant.role,
		scope_id: scope_id(c.grant.scope),
		granted_by: OWNER,
		created_at: '2026-01-01T00:00:00Z'
	}
];

describe('role-scope matching, the in-memory predicates', () => {
	test('without the held grant, no case cell admits the caller', () => {
		const auth = caller(null);
		for (const c of SCOPE_CASES) {
			assert.isFalse(can_view_cell(auth, cell(c), grants(c)), c.name);
			assert.isFalse(can_edit_cell(auth, cell(c), grants(c)), c.name);
		}
	});

	for (const c of SCOPE_CASES) {
		test(c.name, () => {
			const auth = caller(c);
			assert.strictEqual(can_view_cell(auth, cell(c), grants(c)), c.view, 'view');
			assert.strictEqual(can_edit_cell(auth, cell(c), grants(c)), c.edit, 'edit');
			assert.isFalse(can_manage_cell(auth, cell(c)), 'a grant never gives manage');
		});
	}
});
