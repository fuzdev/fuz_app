/**
 * Who `root_reviewer_sql` answers reviews a root, written out by hand from
 * `docs/security.md` § Authorization: a root's reviewers are its manager (a
 * global admin or its owner) and the holders of a moderator role scoped to it
 * ("A moderator reviews, never manages"), and a deleted root has no reviewer
 * ("Deleting a root leaves its contributions").
 *
 * The fragment is read directly on one live and one deleted root, so a
 * mistake the pair check's model shares with the fragment fails here.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import {
	caller_role_grants_cte,
	cell_viewer_params,
	CELL_VIEWER_ANONYMOUS,
	CELL_VIEWER_UNRESTRICTED,
	root_reviewer_sql,
	type CellViewer,
	type RootReviewer
} from '#lib/db/cell_access_sql.ts';
import { query_cell_create, query_cell_delete } from '#lib/db/cell_queries.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db } from '../cell_db_fixture.ts';

const MODERATOR_ROLE = 'moderator';
const MODERATOR_ROLES = [MODERATOR_ROLE];

const seed_actor = async (deps: QueryDeps, username: string): Promise<Uuid> =>
	(await query_create_account_with_actor(deps, { username, password_hash: 'x' })).actor.id;

const as_actor = (
	actor_id: Uuid,
	options: { is_admin?: boolean; moderator_at?: Uuid | null } = {}
): CellViewer => ({
	kind: 'actor',
	actor_id,
	is_admin: options.is_admin ?? false,
	role_grants:
		options.moderator_at === undefined
			? []
			: [{ role: MODERATOR_ROLE, scope_id: options.moderator_at }]
});

const reviewer_of = async (
	deps: QueryDeps,
	viewer: CellViewer,
	root_id: Uuid
): Promise<RootReviewer | null> => {
	const rows = await deps.db.query<{ reviewer: RootReviewer | null }>(
		`WITH ${caller_role_grants_cte('$3', '$4')}
		 SELECT ${root_reviewer_sql('r', { is_admin: '$1', actor_id: '$2' }, '$5')} AS reviewer
		 FROM cell r WHERE r.id = $6`,
		[...cell_viewer_params(viewer), MODERATOR_ROLES, root_id]
	);
	assert.strictEqual(rows.length, 1, 'the reviewer read missed the root');
	return rows[0]!.reviewer;
};

describe_db('root_reviewer_sql', (get_db) => {
	test('a live root’s manager and scoped moderators review it; a deleted root has no reviewer', async () => {
		const deps = { db: get_db() };
		const owner = await seed_actor(deps, 'reviewer_root_owner');
		const admin = await seed_actor(deps, 'reviewer_admin');
		const moderator = await seed_actor(deps, 'reviewer_moderator');
		const global_moderator = await seed_actor(deps, 'reviewer_global_moderator');
		const stranger = await seed_actor(deps, 'reviewer_stranger');
		const live = await query_cell_create(deps, {
			data: {},
			visibility: 'public',
			created_by: owner
		});
		const deleted = await query_cell_create(deps, {
			data: {},
			visibility: 'public',
			created_by: owner
		});
		assert.ok(await query_cell_delete(deps, deleted.id, { deleted_by: owner }));

		const callers = (root_id: Uuid): Array<[string, CellViewer]> => [
			['a global admin', as_actor(admin, { is_admin: true })],
			['the owner', as_actor(owner)],
			['a moderator scoped to the root', as_actor(moderator, { moderator_at: root_id })],
			['a moderator held globally', as_actor(global_moderator, { moderator_at: null })],
			['a stranger', as_actor(stranger)],
			['anonymous', CELL_VIEWER_ANONYMOUS],
			['the unrestricted viewer', CELL_VIEWER_UNRESTRICTED]
		];
		const live_expected: Record<string, RootReviewer | null> = {
			'a global admin': 'manager',
			'the owner': 'manager',
			'a moderator scoped to the root': 'moderator',
			'a moderator held globally': null,
			'a stranger': null,
			anonymous: null,
			'the unrestricted viewer': 'manager'
		};
		for (const [label, viewer] of callers(live.id)) {
			assert.strictEqual(
				await reviewer_of(deps, viewer, live.id),
				live_expected[label],
				`a live root: ${label}`
			);
		}
		for (const [label, viewer] of callers(deleted.id)) {
			assert.strictEqual(
				await reviewer_of(deps, viewer, deleted.id),
				null,
				`a deleted root: ${label}`
			);
		}
	});
});
