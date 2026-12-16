/**
 * A system cell (`created_by` null) in the in-memory predicates, held to
 * `docs/security.md` § Authorization, "Who reaches a cell": "A system cell
 * (`created_by` null) has no owner. Only a global `admin` edits it; an
 * `editor` grant on one gives view." An `editor` grant gives view while the
 * cell is not `rejected`, as on any cell.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { can_edit_cell, can_manage_cell, can_view_cell } from '#lib/auth/cell_authorize.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import type { RequestActorContext } from '#lib/auth/request_context.ts';
import type { CellRow } from '#lib/db/cell_queries.ts';
import type { CellGrantRow } from '#lib/db/cell_grant_queries.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { create_test_context, type TestRoleGrantOverrides } from '#lib/testing/entities.ts';

const CALLER = '0a000000-0000-4000-8000-00000000000a' as Uuid;
const OWNER = '0b000000-0000-4000-8000-00000000000b' as Uuid;
const CELL_ID = '0c000000-0000-4000-8000-00000000000c' as Uuid;
const ROLE = 'member';

const ctx = (held: Array<TestRoleGrantOverrides> = []): RequestActorContext => {
	const base = create_test_context(held.map((h) => ({ actor_id: CALLER, ...h })));
	return { ...base, actor: { ...base.actor, id: CALLER } };
};

const cell = (created_by: Uuid | null, review_state: string | null): CellRow => ({
	id: CELL_ID,
	data: {},
	kind: 'note',
	visibility: 'private',
	path: null,
	refs: null,
	parent_id: null,
	root_id: null,
	review_state,
	revision: 0,
	policy: null,
	created_at: '2026-01-01T00:00:00Z',
	updated_at: null,
	deleted_at: null,
	created_by,
	updated_by: null,
	grant_count: 1
});

const editor_grant = (principal: Pick<CellGrantRow, 'actor_id' | 'role'>): CellGrantRow => ({
	id: '0d000000-0000-4000-8000-00000000000d' as Uuid,
	cell_id: CELL_ID,
	level: 'editor',
	scope_id: null,
	granted_by: null,
	created_at: '2026-01-01T00:00:00Z',
	...principal
});

/** The editor grants, each with a caller it names. */
const EDITORS: Array<[string, CellGrantRow, RequestActorContext]> = [
	['an actor editor grant', editor_grant({ actor_id: CALLER, role: null }), ctx()],
	[
		'a role editor grant',
		editor_grant({ actor_id: null, role: ROLE }),
		ctx([{ role: ROLE, scope_id: null }])
	]
];

/** The markers an editor grant gives view on: every one but `rejected`. */
const EDITOR_VIEWS: Array<string | null> = [null, 'admitted', 'pending'];

describe('a system cell is a global admin’s alone to edit', () => {
	for (const [label, grant, auth] of EDITORS) {
		test(`${label} on a system cell gives view, never edit or manage`, () => {
			for (const review_state of EDITOR_VIEWS) {
				const system = cell(null, review_state);
				const m = `${label}, review ${review_state}`;
				assert.isTrue(can_view_cell(auth, system, [grant]), `${m}: view`);
				assert.isFalse(can_edit_cell(auth, system, [grant]), `${m}: edit`);
				assert.isFalse(can_manage_cell(auth, system), `${m}: manage`);
				// the control: the same grant edits an owned cell
				assert.isTrue(can_edit_cell(auth, cell(OWNER, review_state), [grant]), `${m}: owned`);
			}
		});
	}

	test('a global admin edits and manages a system cell', () => {
		const admin = ctx([{ role: ROLE_ADMIN, scope_id: null }]);
		const system = cell(null, null);
		assert.isTrue(can_edit_cell(admin, system, []));
		assert.isTrue(can_manage_cell(admin, system));
	});
});
