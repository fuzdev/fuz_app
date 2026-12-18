/**
 * `query_cell_for_viewer` and `query_cell_for_viewer_with_review`, the one
 * read every cell gate decides on, held to
 * `docs/security.md` § Authorization ("Who reaches a cell") by expectations
 * written out from it: the level by review marker and caller, a system cell, a
 * scoped `admin` row, a root's reviewer and the steward arm.
 *
 * The pair check (`cell_access_sql.pairs.db.test.ts`) holds the same read to
 * the model; these are the cases the model could share a mistake on, and the
 * read's own shape: a missing and a deleted id answer `null`, a hidden one its
 * row at `'none'`, and the level-only read answers no reviewer and no steward,
 * neither beside the cell nor in it.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import {
	query_cell_create,
	query_cell_delete,
	query_cell_for_viewer,
	query_cell_for_viewer_with_review
} from '#lib/db/cell_queries.ts';
import { query_cell_grant_create } from '#lib/db/cell_grant_queries.ts';
import type { CellAccess } from '#lib/db/cell_access_sql.ts';
import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import { create_role_registry, ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_cell_scope_kind } from '#lib/auth/grant_scope.ts';
import { create_test_context, type TestRoleGrantOverrides } from '#lib/testing/entities.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import type { CellVisibility } from '#lib/auth/cell_action_specs.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db } from '../cell_db_fixture.ts';

/** Every marker the column admits (`cell_review_state_known`). */
const REVIEW_STATES: Array<string | null> = [null, 'admitted', 'pending', 'rejected'];

const MEMBER = 'member';
const MODERATOR = 'moderator';

/** A registry with a moderator role at the cell-backed `space` kind. */
const roles = create_role_registry(
	[
		{ name: MODERATOR, scope_authority: 'moderator', applicable_scope_kinds: ['space'] },
		{ name: MEMBER, applicable_scope_kinds: ['space'] }
	],
	{ scope_kinds: create_scope_kind_registry({ space: create_cell_scope_kind('forum') }) }
);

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
	options: {
		visibility?: CellVisibility;
		review_state?: string | null;
		root_id?: Uuid;
	} = {}
): Promise<Uuid> =>
	(
		await query_cell_create(deps, {
			data: {},
			kind: options.root_id ? 'post' : 'forum',
			visibility: options.visibility ?? 'private',
			review_state: options.review_state ?? null,
			parent_id: options.root_id ?? null,
			root_id: options.root_id ?? null,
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

/** The caller's level on `id`, asserting the read finds the row. */
const access_of = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	id: Uuid
): Promise<CellAccess> => {
	const read = await query_cell_for_viewer(deps, auth, id);
	assert.ok(read, 'a live cell is read');
	return read.access;
};

/** The caller's reviewer and steward answers on `id`, with the moderator roles. */
const review_of = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	id: Uuid
): Promise<{ reviewer: string | null; steward: boolean } | null> => {
	const read = await query_cell_for_viewer_with_review(deps, auth, id, roles.moderator_roles);
	return read && { reviewer: read.reviewer, steward: read.steward };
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
		assert.isNull(await review_of(deps, owner_view, deleted), "owner's deleted, with review");
		const read = await query_cell_for_viewer(deps, viewer, hidden);
		assert.ok(read);
		assert.strictEqual(read.cell.id, hidden);
		assert.strictEqual(read.access, 'none');
	});

	test('the level by review marker and caller', async () => {
		const deps = { db: get_db() };
		const owner = await seed_actor(deps, 'lv_owner');
		const stranger = await seed_actor(deps, 'lv_stranger');
		const holder = await seed_actor(deps, 'lv_holder');
		const role_holder = await seed_actor(deps, 'lv_role_holder');
		const admin = await seed_actor(deps, 'lv_admin');
		for (const review_state of REVIEW_STATES) {
			for (const visibility of ['public', 'private'] as const) {
				const m = `${visibility} ${String(review_state)}`;
				// an audience: unreviewed or admitted; an editor: every marker but rejected
				const audience = review_state === null || review_state === 'admitted';
				const editor = review_state !== 'rejected';
				const viewers = await create(deps, owner, { visibility, review_state });
				await grant(deps, viewers, 'viewer', { actor_id: holder });
				await grant(deps, viewers, 'viewer', { role: MEMBER });
				const editors = await create(deps, owner, { visibility, review_state });
				await grant(deps, editors, 'editor', { role: MEMBER });
				const as_public = visibility === 'public' && audience ? 'view' : 'none';
				assert.strictEqual(await access_of(deps, null, viewers), as_public, `anon ${m}`);
				assert.strictEqual(await access_of(deps, ctx(stranger), viewers), as_public, m);
				assert.strictEqual(await access_of(deps, ctx(owner), viewers), 'manage', `owner ${m}`);
				assert.strictEqual(
					await access_of(deps, ctx(admin, [{ role: ROLE_ADMIN }]), viewers),
					'manage',
					`admin ${m}`
				);
				const by_grant = audience ? 'view' : as_public;
				assert.strictEqual(
					await access_of(deps, ctx(holder), viewers),
					by_grant,
					`actor grant ${m}`
				);
				assert.strictEqual(
					await access_of(deps, ctx(role_holder, [{ role: MEMBER }]), viewers),
					by_grant,
					`role grant ${m}`
				);
				// an editor grant edits, and reads what it edits, while its marker admits an editor
				assert.strictEqual(
					await access_of(deps, ctx(role_holder, [{ role: MEMBER }]), editors),
					editor ? 'edit' : as_public,
					`role editor grant ${m}`
				);
			}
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
			// every marker an editor grant gives view on
			for (const review_state of [null, 'admitted', 'pending']) {
				const m = `${label}, review ${String(review_state)}`;
				const system = await create(deps, null, { review_state });
				await give(system);
				assert.strictEqual(await access_of(deps, auth, system), 'view', `${m}: system`);
				// the control: the same grant edits an owned cell
				const owned = await create(deps, owner, { review_state });
				await give(owned);
				assert.strictEqual(await access_of(deps, auth, owned), 'edit', `${m}: owned`);
			}
		}
		const admin = ctx(caller, [{ role: ROLE_ADMIN }]);
		assert.strictEqual(await access_of(deps, admin, await create(deps, null)), 'manage');
	});

	test('a scoped admin row is no admin: no bypass, and no reviewer of its root', async () => {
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
		assert.deepEqual(await review_of(deps, scoped, root), { reviewer: null, steward: false });
		assert.deepEqual(await review_of(deps, global, root), { reviewer: 'manager', steward: false });
		const moderator = ctx(caller, [{ role: MODERATOR, scope_kind: 'space', scope_id: root }]);
		for (const review_state of ['pending', 'rejected']) {
			const post = await create(deps, owner, { root_id: root, review_state });
			assert.isFalse((await review_of(deps, scoped, post))!.steward, review_state);
			// the control: a moderator at the root stewards it
			assert.isTrue((await review_of(deps, moderator, post))!.steward, `${review_state}: control`);
		}
	});

	describe('a root and its reviewers', () => {
		test('a manager is the root owner or a global admin; a moderator manages nothing', async () => {
			const deps = { db: get_db() };
			const root_owner = await seed_actor(deps, 'rv_root_owner');
			const moderator = await seed_actor(deps, 'rv_moderator');
			const admin = await seed_actor(deps, 'rv_admin');
			const root = await create(deps, root_owner, { visibility: 'public' });
			const other_root = await create(deps, root_owner, { visibility: 'public' });
			const scoped = (overrides: TestRoleGrantOverrides = {}): TestRoleGrantOverrides => ({
				role: MODERATOR,
				scope_kind: 'space',
				scope_id: root,
				...overrides
			});
			const reviewer = async (auth: RequestContext | null, id = root) =>
				(await review_of(deps, auth, id))!.reviewer;
			assert.strictEqual(await reviewer(ctx(root_owner)), 'manager', 'owner');
			assert.strictEqual(await reviewer(ctx(admin, [{ role: ROLE_ADMIN }])), 'manager', 'admin');
			assert.strictEqual(await reviewer(ctx(root_owner, [scoped()])), 'manager', 'owner moderator');
			const moderating = ctx(moderator, [scoped()]);
			assert.strictEqual(await reviewer(moderating), 'moderator', 'moderator');
			assert.strictEqual(await access_of(deps, moderating, root), 'view', 'never manages');
			assert.isNull(await reviewer(null), 'anon');
			assert.isNull(await reviewer(ctx(moderator, [scoped()]), other_root), 'another root');
			const refused: Array<[string, TestRoleGrantOverrides]> = [
				['another root', scoped({ scope_id: other_root })],
				['a global grant row', scoped({ scope_kind: null, scope_id: null })],
				['a role with no scope authority', scoped({ role: MEMBER })]
			];
			for (const [label, held] of refused) {
				assert.isNull(await reviewer(ctx(moderator, [held])), label);
			}
			// a registry with no moderator role, and a read that asks for the level alone
			const read = await query_cell_for_viewer_with_review(deps, moderating, root, []);
			assert.isNull(read!.reviewer, 'no moderator roles');
			const level_only = await query_cell_for_viewer(deps, ctx(root_owner), root);
			assert.deepEqual(level_only && Object.keys(level_only).sort(), ['access', 'cell']);
			assert.notProperty(level_only!.cell, 'reviewer', 'no reviewer in the cell');
			assert.strictEqual(level_only!.access, 'manage', 'the level alone');
			// a deleted root is read by no one
			assert.ok(await query_cell_delete(deps, root, { deleted_by: root_owner }));
			assert.isNull(await review_of(deps, ctx(root_owner), root), 'a deleted root');
		});

		test('a NULL-owner root is moderatable', async () => {
			const deps = { db: get_db() };
			const moderator = await seed_actor(deps, 'nr_moderator');
			const stranger = await seed_actor(deps, 'nr_stranger');
			const root = await create(deps, null, { visibility: 'public' });
			const moderating = ctx(moderator, [{ role: MODERATOR, scope_kind: 'space', scope_id: root }]);
			assert.strictEqual((await review_of(deps, moderating, root))!.reviewer, 'moderator');
			assert.isNull((await review_of(deps, ctx(stranger), root))!.reviewer);
		});

		test('the steward arm: a reviewer of the live root, on a pending or rejected contribution', async () => {
			const deps = { db: get_db() };
			const root_owner = await seed_actor(deps, 'sw_root_owner');
			const author = await seed_actor(deps, 'sw_author');
			const holder = await seed_actor(deps, 'sw_holder');
			const stranger = await seed_actor(deps, 'sw_stranger');
			const moderator = await seed_actor(deps, 'sw_moderator');
			const admin = await seed_actor(deps, 'sw_admin');
			const root = await create(deps, root_owner, { visibility: 'public' });
			const other_root = await create(deps, root_owner, { visibility: 'public' });
			const moderating = (scope_id: Uuid) =>
				ctx(moderator, [{ role: MODERATOR, scope_kind: 'space', scope_id }]);
			for (const review_state of REVIEW_STATES) {
				const m = String(review_state);
				const stewardable = review_state === 'pending' || review_state === 'rejected';
				const audience = review_state === null || review_state === 'admitted';
				const post = await create(deps, author, { root_id: root, review_state });
				await grant(deps, post, 'viewer', { actor_id: holder });
				const steward = async (auth: RequestContext | null) =>
					(await review_of(deps, auth, post))!.steward;
				assert.isFalse(await steward(null), `anon ${m}`);
				assert.strictEqual(await steward(ctx(root_owner)), stewardable, `root owner ${m}`);
				// the steward arm is never the level
				assert.strictEqual(await access_of(deps, ctx(root_owner), post), 'none', `${m}: no view`);
				assert.strictEqual(
					await steward(ctx(admin, [{ role: ROLE_ADMIN }])),
					stewardable,
					`admin ${m}`
				);
				assert.strictEqual(await steward(moderating(root)), stewardable, `moderator ${m}`);
				assert.isFalse(await steward(moderating(other_root)), `another root's moderator ${m}`);
				// the author reads through the owner arm, never the steward arm
				assert.isFalse(await steward(ctx(author)), `author ${m}`);
				assert.strictEqual(await access_of(deps, ctx(author), post), 'manage', `author ${m}`);
				assert.isFalse(await steward(ctx(stranger)), `stranger ${m}`);
				assert.isFalse(await steward(ctx(holder)), `grant holder ${m}`);
				assert.strictEqual(
					await access_of(deps, ctx(holder), post),
					audience ? 'view' : 'none',
					`grant holder views ${m}`
				);
				// and only with the moderator roles asked for
				const level_only = await query_cell_for_viewer(deps, ctx(root_owner), post);
				assert.notProperty(level_only, 'steward', `level only ${m}`);
				assert.notProperty(level_only!.cell, 'steward', `level only, in the cell ${m}`);
			}
			// a root itself is no contribution
			assert.isFalse((await review_of(deps, ctx(root_owner), root))!.steward, 'a root');
			// a deleted root stewards nothing
			const pending = await create(deps, author, { root_id: root, review_state: 'pending' });
			assert.isTrue((await review_of(deps, ctx(root_owner), pending))!.steward, 'control');
			assert.ok(await query_cell_delete(deps, root, { deleted_by: root_owner }));
			assert.isFalse((await review_of(deps, ctx(root_owner), pending))!.steward, 'deleted root');
		});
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
