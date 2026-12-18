/**
 * `filter_visible_target_ids`, the `cell_get` bundle's far-end filter: one
 * query through the view rule's SQL form. It drops tombstones and unknown ids,
 * and admits exactly what the one read (`query_cell_for_viewer`) admits to
 * view, held to expectations written out from `docs/security.md`
 * § Authorization: the owner reads every cell; anyone else a public one, and a
 * viewer grant's holder a granted one, while its review admits an audience.
 *
 * @module
 */

import { assert, test } from 'vitest';

import {
	query_cell_create,
	query_cell_delete,
	query_cell_for_viewer
} from '#lib/db/cell_queries.ts';
import { query_cell_grant_create } from '#lib/db/cell_grant_queries.ts';
import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import { cell_viewer_from_auth } from '#lib/auth/cell_authorize.ts';
import { filter_visible_target_ids } from '#lib/auth/cell_relation_visibility.ts';
import { create_test_context } from '#lib/testing/entities.ts';
import type { RequestActorContext } from '#lib/auth/request_context.ts';
import type { CellVisibility } from '#lib/auth/cell_action_specs.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db } from '../cell_db_fixture.ts';

/** Every marker the column admits (`cell_review_state_known`). */
const REVIEW_STATES: Array<string | null> = [null, 'admitted', 'pending', 'rejected'];
const VISIBILITIES: Array<CellVisibility> = ['public', 'private'];

const seed_actor = async (deps: QueryDeps, username: string): Promise<Uuid> =>
	(await query_create_account_with_actor(deps, { username, password_hash: 'x' })).actor.id;

const ctx = (actor_id: Uuid): RequestActorContext => {
	const base = create_test_context([]);
	return { ...base, actor: { ...base.actor, id: actor_id } };
};

describe_db('filter_visible_target_ids', (get_db) => {
	test('drops tombstones and unknown ids; duplicates are harmless', async () => {
		const deps = { db: get_db() };
		const owner = await seed_actor(deps, 'far_owner');
		const live = await query_cell_create(deps, {
			data: {},
			kind: 'post',
			visibility: 'private',
			review_state: 'pending',
			created_by: owner
		});
		const dead = await query_cell_create(deps, {
			data: {},
			kind: 'post',
			visibility: 'public',
			created_by: owner
		});
		await query_cell_delete(deps, dead.id);
		const unknown = '00000000-0000-4000-8000-000000000000' as Uuid;
		assert.deepEqual(await filter_visible_target_ids(deps, ctx(owner), []), new Set());
		assert.deepEqual(
			await filter_visible_target_ids(deps, ctx(owner), [live.id, live.id, dead.id, unknown]),
			new Set([live.id])
		);
	});

	test('admits what the one read admits to view, as stated', async () => {
		const deps = { db: get_db() };
		const owner = await seed_actor(deps, 'far_view_owner');
		const holder = await seed_actor(deps, 'far_view_holder');
		const stranger = await seed_actor(deps, 'far_view_stranger');
		const cells: Array<{ id: Uuid; public: boolean; granted: boolean; audience: boolean }> = [];
		for (const review_state of REVIEW_STATES) {
			for (const visibility of VISIBILITIES) {
				for (const granted of [false, true]) {
					const { id } = await query_cell_create(deps, {
						data: {},
						kind: 'post',
						visibility,
						review_state,
						created_by: owner
					});
					if (granted) {
						await query_cell_grant_create(deps, {
							cell_id: id,
							level: 'viewer',
							principal: { kind: 'actor', actor_id: holder },
							granted_by: owner
						});
					}
					const audience = review_state === null || review_state === 'admitted';
					cells.push({ id, public: visibility === 'public', granted, audience });
				}
			}
		}
		const ids = cells.map((c) => c.id);
		const callers = [
			['anon', null],
			['owner', ctx(owner)],
			['holder', ctx(holder)],
			['stranger', ctx(stranger)]
		] as const;
		for (const [label, auth] of callers) {
			const visible = await filter_visible_target_ids(deps, auth, ids);
			for (const c of cells) {
				const stated =
					label === 'owner' || (c.audience && (c.public || (label === 'holder' && c.granted)));
				assert.strictEqual(visible.has(c.id), stated, `${label} ${c.id}: stated`);
				const read = await query_cell_for_viewer(deps, cell_viewer_from_auth(auth), c.id, null);
				assert.strictEqual(visible.has(c.id), read!.access !== 'none', `${label} ${c.id}: read`);
			}
		}
	});
});
