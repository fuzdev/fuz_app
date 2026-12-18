/**
 * A request context built from a `CellViewer`, for the checks that walk
 * viewers but call a read that takes a request context (the one read,
 * `query_cell_for_viewer` and `query_cell_for_viewer_with_review`, and
 * `query_cell_visible_ids`).
 *
 * @module
 */

import { assert } from 'vitest';

import { cell_viewer_from_auth, type CellViewer } from '#lib/db/cell_access_sql.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import {
	create_test_account,
	create_test_actor,
	create_test_role_grant
} from '#lib/testing/entities.ts';

/**
 * The request context `viewer` stands for: anonymous is `null`; an actor is a
 * context acting as its actor, holding its role grants (the global `admin`
 * grant among them exactly when `is_admin`). Binds back to the
 * same viewer (`cell_viewer_from_auth`), asserted, so a context built wrong
 * fails here rather than in the check that uses it.
 *
 * @param viewer - the caller, never the unrestricted viewer
 * @returns the caller's request context
 */
export const cell_viewer_context = (viewer: CellViewer): RequestContext | null => {
	assert.notStrictEqual(viewer.kind, 'unrestricted', 'the unrestricted viewer has no caller');
	if (viewer.kind !== 'actor') return null;
	const held = viewer.role_grants.map((g) => ({ role: g.role, scope_id: g.scope_id }));
	assert.strictEqual(
		viewer.is_admin,
		held.some((g) => g.role === ROLE_ADMIN && g.scope_id === null),
		'a viewer binds is_admin from its global admin grant'
	);
	const ctx: RequestContext = {
		account: create_test_account({ id: '0c000000-0000-4000-8000-00000000000c' }),
		actor: create_test_actor({ id: viewer.actor_id }),
		role_grants: held.map((g, i) =>
			create_test_role_grant({
				id: `0c100000-0000-4000-8000-${String(i).padStart(12, '0')}`,
				actor_id: viewer.actor_id,
				role: g.role,
				scope_kind: g.scope_id === null ? null : 'space',
				scope_id: g.scope_id
			})
		)
	};
	const bound = cell_viewer_from_auth(ctx);
	assert.ok(bound.kind === 'actor', 'an actor context binds an actor');
	assert.deepEqual(
		{
			actor_id: bound.actor_id,
			is_admin: bound.is_admin,
			role_grants: bound.role_grants.map((g) => ({ role: g.role, scope_id: g.scope_id }))
		},
		{ actor_id: viewer.actor_id, is_admin: viewer.is_admin, role_grants: held },
		'the context binds another viewer'
	);
	return ctx;
};
