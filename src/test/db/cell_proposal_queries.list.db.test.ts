/**
 * Who `query_cell_proposal_list` lists another actor's proposal to. A caller
 * lists its own proposals and those under roots it reviews, and a root's
 * reviewers are its manager and its moderators: "actors holding an active
 * grant of a role with `scope_authority: 'moderator'` scoped to the root"
 * (`docs/security.md` § Authorization, "A moderator reviews, never manages").
 * So a role with no scope authority, held at the root, lists nothing of
 * anyone else's; a moderator role held there is the control.
 *
 * And a deleted root has no reviewer (`docs/security.md` § Authorization,
 * "Deleting a root leaves its contributions"): once the root is soft-deleted,
 * its owner neither lists the proposals under it nor reads its pending
 * contributions through the steward arm of `query_cell_list`. A global admin
 * still lists them, through the list's own admin arm: that is the code as
 * built, not the statement.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import { cell_viewer_from_auth } from '#lib/auth/cell_authorize.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import { query_cell_create, query_cell_delete, query_cell_list } from '#lib/db/cell_queries.ts';
import {
	query_cell_proposal_list,
	query_cell_proposal_open
} from '#lib/db/cell_proposal_queries.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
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

	test('a deleted root’s owner reviews nothing under it: no proposal, no steward read', async () => {
		const deps = { db: get_db() };
		const root_owner = await seed_actor(deps, 'deleted_root_owner');
		const author = await seed_actor(deps, 'deleted_root_author');
		const root = await query_cell_create(deps, {
			data: {},
			visibility: 'public',
			created_by: root_owner
		});
		const admitted = await query_cell_create(deps, {
			data: {},
			visibility: 'public',
			review_state: 'admitted',
			root_id: root.id,
			parent_id: root.id,
			created_by: author
		});
		const pending = await query_cell_create(deps, {
			data: {},
			visibility: 'public',
			review_state: 'pending',
			root_id: root.id,
			parent_id: root.id,
			created_by: author
		});
		const proposal = await query_cell_proposal_open(deps, {
			cell_id: admitted.id,
			root_id: root.id,
			created_by: author,
			base_revision: 0,
			op: {}
		});

		const as_actor = (actor_id: Uuid, roles: Array<string> = []): RequestContext => {
			const base = create_test_context(
				roles.map((role) => ({ actor_id, role, scope_kind: null, scope_id: null }))
			);
			return { ...base, actor: { ...base.actor, id: actor_id } };
		};
		const proposals = async (auth: RequestContext): Promise<Array<Uuid>> =>
			(
				await query_cell_proposal_list(deps, {
					state: 'open',
					viewer: cell_viewer_from_auth(auth),
					moderator_roles: MODERATOR_ROLES,
					limit: 100
				})
			).map((p) => p.id);
		const queue = async (auth: RequestContext): Promise<Array<Uuid>> =>
			(
				await query_cell_list(deps, {
					viewer: cell_viewer_from_auth(auth),
					moderator_roles: MODERATOR_ROLES,
					root_id: root.id,
					review_state: 'pending',
					limit: 100
				})
			).map((c) => c.id);
		const owner = as_actor(root_owner);

		// the controls, while the root is live
		assert.deepEqual(await proposals(owner), [proposal.id], 'the live root’s owner lists it');
		assert.deepEqual(await queue(owner), [pending.id], 'the live root’s owner stewards it');

		assert.ok(await query_cell_delete(deps, root.id, { deleted_by: root_owner }));
		assert.deepEqual(await proposals(owner), [], 'the deleted root’s owner lists nothing');
		assert.deepEqual(await queue(owner), [], 'the deleted root’s owner stewards nothing');
		// the contribution outlives the root: its author still reads it under the root
		assert.deepEqual(
			await queue(as_actor(author)),
			[pending.id],
			'the pending contribution outlives its root'
		);
		// the author still lists its own
		assert.deepEqual(await proposals(as_actor(author)), [proposal.id]);

		// as built, not as `docs/security.md` states: a global admin still lists the
		// proposals under a deleted root, through the list's own admin arm
		const admin = await seed_actor(deps, 'deleted_root_admin');
		assert.deepEqual(await proposals(as_actor(admin, [ROLE_ADMIN])), [proposal.id]);
	});
});
