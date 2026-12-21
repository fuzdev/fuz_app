/**
 * `query_cell_list` with `shared_with_caller_only` (`shared_with: 'me'`) lists
 * what a grant lets the caller view and the caller doesn't own: a cell the
 * caller owns never appears, even under a grant naming the caller, by actor or
 * by a role it holds. The other actor's cell with the same grants is the
 * control.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import { cell_caller_from_auth } from '#lib/db/cell_access_sql.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import { query_cell_create, query_cell_list } from '#lib/db/cell_queries.ts';
import { query_cell_grant_create } from '#lib/db/cell_grant_queries.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { create_test_context } from '#lib/testing/entities.ts';

import { describe_db } from '../cell_db_fixture.ts';

const ROLE = 'member';

const seed_actor = async (deps: QueryDeps, username: string): Promise<Uuid> =>
	(await query_create_account_with_actor(deps, { username, password_hash: 'x' })).actor.id;

describe_db('shared_with: me', (get_db) => {
	test('never lists a cell the caller owns, even under a grant naming the caller', async () => {
		const deps = { db: get_db() };
		const caller_actor = await seed_actor(deps, 'shared_with_caller');
		const other = await seed_actor(deps, 'shared_with_other');
		const granted_cell = async (created_by: Uuid): Promise<Uuid> => {
			const { id } = await query_cell_create(deps, { data: {}, visibility: 'private', created_by });
			await query_cell_grant_create(deps, {
				cell_id: id,
				level: 'viewer',
				principal: { kind: 'actor', actor_id: caller_actor },
				granted_by: created_by
			});
			await query_cell_grant_create(deps, {
				cell_id: id,
				level: 'editor',
				principal: { kind: 'role', role: ROLE, scope_id: null },
				granted_by: created_by
			});
			return id;
		};
		const owned = await granted_cell(caller_actor);
		const shared = await granted_cell(other);

		const base = create_test_context([{ actor_id: caller_actor, role: ROLE, scope_id: null }]);
		const auth: RequestContext = { ...base, actor: { ...base.actor, id: caller_actor } };
		const listed = (
			await query_cell_list(deps, {
				caller: cell_caller_from_auth(auth),
				limit: 100,
				shared_with_caller_only: true
			})
		).map((c) => c.id);
		assert.deepEqual(listed, [shared]);
		assert.notInclude(listed, owned);
	});
});
