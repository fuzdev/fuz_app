/**
 * `query_cell_for_viewer`, the one read every cell gate decides on, held to
 * `docs/security.md` § Authorization ("Who reaches a cell") by expectations
 * written out from it: the level by visibility and caller, a system cell, and
 * a scoped `admin` row.
 *
 * The pair check (`cell_access_sql.pairs.db.test.ts`) holds the same read to
 * the model; these are the cases the model could share a mistake on, and the
 * read's own shape: a missing and a deleted id answer `null`, a hidden one its
 * row at `'none'`, and the read answers the cell and the level alone; the
 * level-only read (`query_cell_access_for_viewer`) answers those cases alike.
 *
 * @module
 */

import { assert, test } from 'vitest';

import {
	query_cell_access_for_viewer,
	query_cell_create,
	query_cell_delete,
	query_cell_for_viewer
} from '#lib/db/cell_queries.ts';
import { query_cell_grant_create } from '#lib/db/cell_grant_queries.ts';
import type { CellAccess } from '#lib/db/cell_access_sql.ts';
import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { create_test_context, type TestRoleGrantOverrides } from '#lib/testing/entities.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import type { CellVisibility } from '#lib/auth/cell_action_specs.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db } from '../cell_db_fixture.ts';

const MEMBER = 'member';

const seed_actor = async (deps: QueryDeps, username: string): Promise<Uuid> =>
	(await query_create_account_with_actor(deps, { username, password_hash: 'x' })).actor.id;

/** A caller acting as `actor_id`, holding `grants`. */
const ctx = (actor_id: Uuid, grants: Array<TestRoleGrantOverrides> = []): RequestContext => {
	const base = create_test_context(grants.map((g) => ({ actor_id, ...g })));
	return { ...base, actor: { ...base.actor, id: actor_id } };
};

const create = async (
	deps: QueryDeps,
	created_by: Uuid | null,
	options: { visibility?: CellVisibility } = {}
): Promise<Uuid> =>
	(
		await query_cell_create(deps, {
			data: {},
			kind: 'forum',
			visibility: options.visibility ?? 'private',
			created_by
		})
	).id;

const grant = async (
	deps: QueryDeps,
	cell_id: Uuid,
	level: 'viewer' | 'editor',
	principal: { actor_id: Uuid } | { role: string; scope_id?: Uuid | null }
): Promise<void> => {
	await query_cell_grant_create(deps, {
		cell_id,
		level,
		principal:
			'actor_id' in principal
				? { kind: 'actor', actor_id: principal.actor_id }
				: { kind: 'role', role: principal.role, scope_id: principal.scope_id ?? null },
		granted_by: null
	});
};

/**
 * The caller's level on `id`, asserting the read finds the row and the
 * level-only read (`query_cell_access_for_viewer`) answers the same level.
 */
const access_of = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	id: Uuid
): Promise<CellAccess> => {
	const read = await query_cell_for_viewer(deps, auth, id);
	assert.ok(read, 'a live cell is read');
	const level_only = await query_cell_access_for_viewer(deps, auth, id);
	assert.strictEqual(level_only, read.access, "the level-only read's level");
	return read.access;
};

describe_db('query_cell_for_viewer', (get_db) => {
	test('a missing and a deleted id read null; a hidden one its row at none', async () => {
		const deps = { db: get_db() };
		const owner = await seed_actor(deps, 'fv_owner');
		const stranger = await seed_actor(deps, 'fv_stranger');
		const hidden = await create(deps, owner);
		const deleted = await create(deps, owner, { visibility: 'public' });
		assert.ok(await query_cell_delete(deps, deleted, { deleted_by: owner }));
		const viewer = ctx(stranger);
		const missing = '0f000000-0000-4000-8000-00000000000f' as Uuid;
		assert.isNull(await query_cell_for_viewer(deps, viewer, missing), 'missing');
		assert.isNull(await query_cell_for_viewer(deps, viewer, deleted), 'deleted');
		const owner_view = ctx(owner);
		assert.isNull(await query_cell_for_viewer(deps, owner_view, deleted), "owner's deleted");
		const read = await query_cell_for_viewer(deps, viewer, hidden);
		assert.ok(read);
		assert.deepEqual(Object.keys(read).sort(), ['access', 'cell'], 'the cell and the level alone');
		assert.strictEqual(read.cell.id, hidden);
		assert.strictEqual(read.access, 'none');
		// the level-only read answers the same: null for a miss, the level otherwise
		assert.isNull(await query_cell_access_for_viewer(deps, viewer, missing), 'missing, level');
		assert.isNull(await query_cell_access_for_viewer(deps, viewer, deleted), 'deleted, level');
		assert.isNull(
			await query_cell_access_for_viewer(deps, owner_view, deleted),
			"owner's deleted, level"
		);
		assert.strictEqual(await query_cell_access_for_viewer(deps, viewer, hidden), 'none');
		assert.strictEqual(await query_cell_access_for_viewer(deps, owner_view, hidden), 'manage');
	});

	test('the level by visibility and caller', async () => {
		const deps = { db: get_db() };
		const owner = await seed_actor(deps, 'lv_owner');
		const stranger = await seed_actor(deps, 'lv_stranger');
		const holder = await seed_actor(deps, 'lv_holder');
		const role_holder = await seed_actor(deps, 'lv_role_holder');
		const admin = await seed_actor(deps, 'lv_admin');
		for (const visibility of ['public', 'private'] as const) {
			const m = visibility;
			const viewers = await create(deps, owner, { visibility });
			await grant(deps, viewers, 'viewer', { actor_id: holder });
			await grant(deps, viewers, 'viewer', { role: MEMBER });
			const editors = await create(deps, owner, { visibility });
			await grant(deps, editors, 'editor', { role: MEMBER });
			const as_public = visibility === 'public' ? 'view' : 'none';
			assert.strictEqual(await access_of(deps, null, viewers), as_public, `anon ${m}`);
			assert.strictEqual(await access_of(deps, ctx(stranger), viewers), as_public, m);
			assert.strictEqual(await access_of(deps, ctx(owner), viewers), 'manage', `owner ${m}`);
			assert.strictEqual(
				await access_of(deps, ctx(admin, [{ role: ROLE_ADMIN }]), viewers),
				'manage',
				`admin ${m}`
			);
			assert.strictEqual(await access_of(deps, ctx(holder), viewers), 'view', `actor grant ${m}`);
			assert.strictEqual(
				await access_of(deps, ctx(role_holder, [{ role: MEMBER }]), viewers),
				'view',
				`role grant ${m}`
			);
			// an editor grant edits, and reads what it edits
			assert.strictEqual(
				await access_of(deps, ctx(role_holder, [{ role: MEMBER }]), editors),
				'edit',
				`role editor grant ${m}`
			);
		}
	});

	test('a system cell: an editor grant gives view, never edit; a global admin manages it', async () => {
		const deps = { db: get_db() };
		const owner = await seed_actor(deps, 'sys_owner');
		const caller = await seed_actor(deps, 'sys_caller');
		const editors: Array<[string, RequestContext, (id: Uuid) => Promise<void>]> = [
			[
				'an actor editor grant',
				ctx(caller),
				(id) => grant(deps, id, 'editor', { actor_id: caller })
			],
			[
				'a role editor grant',
				ctx(caller, [{ role: MEMBER }]),
				(id) => grant(deps, id, 'editor', { role: MEMBER })
			]
		];
		for (const [label, auth, give] of editors) {
			const m = label;
			const system = await create(deps, null);
			await give(system);
			assert.strictEqual(await access_of(deps, auth, system), 'view', `${m}: system`);
			// the control: the same grant edits an owned cell
			const owned = await create(deps, owner);
			await give(owned);
			assert.strictEqual(await access_of(deps, auth, owned), 'edit', `${m}: owned`);
		}
		const admin = ctx(caller, [{ role: ROLE_ADMIN }]);
		assert.strictEqual(await access_of(deps, admin, await create(deps, null)), 'manage');
	});

	test('a scoped admin row is no admin: no bypass', async () => {
		const deps = { db: get_db() };
		const owner = await seed_actor(deps, 'sa_owner');
		const caller = await seed_actor(deps, 'sa_caller');
		const root = await create(deps, owner, { visibility: 'public' });
		const scoped = ctx(caller, [{ role: ROLE_ADMIN, scope_kind: 'space', scope_id: root }]);
		const global = ctx(caller, [{ role: ROLE_ADMIN }]);
		const private_cell = await create(deps, owner);
		const system_public = await create(deps, null, { visibility: 'public' });
		assert.strictEqual(await access_of(deps, scoped, private_cell), 'none', 'private');
		assert.strictEqual(await access_of(deps, scoped, system_public), 'view', 'system');
		assert.strictEqual(await access_of(deps, global, private_cell), 'manage', 'control');
		assert.strictEqual(await access_of(deps, global, system_public), 'manage', 'control');
	});

	test('an unauthenticated caller and an account-grain one read as anonymous', async () => {
		const deps = { db: get_db() };
		const public_id = await create(deps, null, { visibility: 'public' });
		const private_id = await create(deps, null);
		const { account } = ctx(await seed_actor(deps, 'ag_x'));
		const account_grain: RequestContext = { account, actor: null, role_grants: [] };
		for (const [label, auth] of [
			['unauthenticated', null],
			['account-grain', account_grain]
		] as const) {
			assert.strictEqual(
				(await query_cell_for_viewer(deps, auth, public_id))!.access,
				'view',
				label
			);
			assert.strictEqual(
				(await query_cell_for_viewer(deps, auth, private_id))!.access,
				'none',
				label
			);
		}
	});
});
