/**
 * `query_cell_load_many_within` — the weighed bulk load behind a deep
 * `cell_clone`. The bound is inclusive, each slot weighs, and what the viewer
 * can't see, a tombstone, and an unknown id weigh nothing and answer an empty
 * set, never a refusal.
 *
 * @module
 */

import { assert, test } from 'vitest';

import {
	query_cell_create,
	query_cell_data_bytes,
	query_cell_delete,
	query_cell_load_many_within
} from '#lib/db/cell_queries.ts';
import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import type { CellViewer } from '#lib/db/cell_access_sql.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db } from '../cell_db_fixture.ts';

const seed_viewer = async (
	deps: QueryDeps,
	username: string
): Promise<Extract<CellViewer, { kind: 'actor' }>> => ({
	kind: 'actor',
	actor_id: (await query_create_account_with_actor(deps, { username, password_hash: 'x' })).actor
		.id,
	is_admin: false,
	role_grants: []
});

describe_db('query_cell_load_many_within', (get_db) => {
	test('weighs each slot the viewer sees, up to and including the bound', async () => {
		const deps = { db: get_db() };
		const owner = await seed_viewer(deps, 'within_owner');
		const stranger = await seed_viewer(deps, 'within_stranger');
		const data = { label: 'é'.repeat(10), list: [1, 2, 3] };
		const a = (await query_cell_create(deps, { data, created_by: owner.actor_id })).id;
		const dead = (await query_cell_create(deps, { data, created_by: owner.actor_id })).id;
		await query_cell_delete(deps, dead);
		const unknown = '00000000-0000-4000-8000-000000000000' as Uuid;
		const one = await query_cell_data_bytes(deps, data);
		// two slots of `a` weigh twice and load once
		const ids = [a, a, dead, unknown];

		const at_bound = await query_cell_load_many_within(deps, owner, ids, one * 2);
		assert.deepEqual(
			at_bound?.map((c) => c.id),
			[a]
		);
		assert.notProperty(at_bound![0], 'within');
		assert.isNull(await query_cell_load_many_within(deps, owner, ids, one * 2 - 1));

		assert.deepEqual(await query_cell_load_many_within(deps, owner, [], 0), []);
		assert.deepEqual(await query_cell_load_many_within(deps, owner, [dead], 0), []);
		assert.deepEqual(await query_cell_load_many_within(deps, stranger, [a], 0), []);
	});
});
