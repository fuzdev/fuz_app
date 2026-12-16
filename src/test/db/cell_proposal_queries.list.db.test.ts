/**
 * Who `query_cell_proposal_list` lists another actor's proposal to. A caller
 * lists its own proposals and those under roots it reviews, and a root's
 * reviewers are its manager and its moderators: "actors holding an active
 * grant of a role with `scope_authority: 'moderator'` scoped to the root"
 * (`docs/security.md` § Authorization, "A moderator reviews, never manages").
 * So a role with no scope authority, held at the root, lists nothing of
 * anyone else's; a moderator role held there is the control.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import { cell_viewer_from_auth } from '#lib/auth/cell_authorize.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import { query_cell_create } from '#lib/db/cell_queries.ts';
import {
	query_cell_proposal_list,
	query_cell_proposal_open
} from '#lib/db/cell_proposal_queries.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { create_test_context } from '#lib/testing/entities.ts';

import { describe_db } from '../cell_db_fixture.ts';

const MODERATOR_ROLE = 'moderator';
const MODERATOR_ROLES = [MODERATOR_ROLE];

const seed_actor = async (deps: QueryDeps, username: string): Promise<Uuid> =>
	(await query_create_account_with_actor(deps, { username, password_hash: 'x' })).actor.id;

describe_db('query_cell_proposal_list', (get_db) => {
	test('a role without scope authority, held at the root, lists no one else’s proposal', async () => {
		const deps = { db: get_db() };
		const root_owner = await seed_actor(deps, 'proposal_root_owner');
		const author = await seed_actor(deps, 'proposal_author');
		const caller = await seed_actor(deps, 'proposal_caller');
		const root = await query_cell_create(deps, {
			data: {},
			visibility: 'public',
			created_by: root_owner
		});
		const contribution = await query_cell_create(deps, {
			data: {},
			visibility: 'public',
			review_state: 'admitted',
			root_id: root.id,
			parent_id: root.id,
			created_by: author
		});
		const proposal = await query_cell_proposal_open(deps, {
			cell_id: contribution.id,
			root_id: root.id,
			created_by: author,
			base_revision: 0,
			op: {}
		});

		const listed = async (role: string): Promise<Array<Uuid>> => {
			const base = create_test_context([
				{ actor_id: caller, role, scope_kind: 'space', scope_id: root.id }
			]);
			const auth: RequestContext = { ...base, actor: { ...base.actor, id: caller } };
			return (
				await query_cell_proposal_list(deps, {
					state: 'open',
					viewer: cell_viewer_from_auth(auth),
					moderator_roles: MODERATOR_ROLES,
					limit: 100
				})
			).map((p) => p.id);
		};
		assert.deepEqual(await listed('member'), [], 'a member of the root reviews nothing');
		assert.deepEqual(await listed('admin'), [], 'a scoped admin reviews nothing');
		assert.deepEqual(await listed(MODERATOR_ROLE), [proposal.id], 'the control: a moderator');
	});
});
