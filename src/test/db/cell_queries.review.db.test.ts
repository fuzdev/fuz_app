/**
 * How `cell.review_state` gates the `query_cell_list` read arms — the SQL twin
 * of `can_view_cell`'s review rule.
 *
 * A cell's effective audience is its visibility or grants **and** its
 * review admission (unreviewed or `'admitted'`): the public and viewer
 * grant arms of the general predicate and the `shared_with` semi-join require
 * it, an `editor` grant admits a pending contribution too (editor admission),
 * and the owner and admin arms don't. The general predicate's steward arm (the
 * SQL twin of `can_steward_cell`) admits the owner of a live governing root to
 * the pending and rejected contributions under it — the review queue — and
 * the `shared_with` semi-join has no steward arm. A moderator of the root —
 * one of the registry's `moderator_roles` among the viewer's role grants,
 * scoped to the root — is admitted alike, and the arm agrees with
 * `can_steward_cell` cell for cell over the same grants, whatever their scope.
 * Neither filters revoked or expired grants: the request loader does, which the
 * action tests cover, and a context grant carrying an ended stamp matches in
 * both. Twin of the Rust `fuz_cell/tests/cell_review_reads.rs`.
 *
 * @module
 */

import { assert, test } from 'vitest';

import {
	query_cell_create,
	query_cell_delete,
	query_cell_get,
	query_cell_list,
	type CellListParams
} from '#lib/db/cell_queries.ts';
import { query_cell_grant_create } from '#lib/db/cell_grant_queries.ts';
import {
	CELL_VIEWER_ANONYMOUS,
	CELL_VIEWER_UNRESTRICTED,
	type CellViewer
} from '#lib/db/cell_access_sql.ts';
import {
	cell_review_admits_audience,
	cell_review_admits_editor,
	cell_review_is_stewardable
} from '#lib/db/cell_review.ts';
import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import {
	can_steward_cell,
	can_view_cell,
	cell_viewer_from_auth
} from '#lib/auth/cell_authorize.ts';
import { create_role_registry } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_cell_scope_kind } from '#lib/auth/grant_scope.ts';
import { create_test_context, type TestRoleGrantOverrides } from '#lib/testing/entities.ts';
import type { RequestActorContext } from '#lib/auth/request_context.ts';
import type { CellVisibility } from '#lib/auth/cell_action_specs.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db } from '../cell_db_fixture.ts';

/** Unreviewed, the three literals, and a marker no rule names. */
/** Every marker the column admits (`cell_review_state_known`). */
const REVIEW_STATES: Array<string | null> = [null, 'admitted', 'pending', 'rejected'];

const ROLE = 'member';

const seed_actor = async (deps: QueryDeps, username: string): Promise<Uuid> =>
	(
		await query_create_account_with_actor(deps, {
			username,
			password_hash: 'x'
		})
	).actor.id;

/** `CellListParams` with the moderator roles defaulting to none. */
type ListParams = Omit<CellListParams, 'moderator_roles'> &
	Partial<Pick<CellListParams, 'moderator_roles'>>;

const list_ids = async (deps: QueryDeps, params: ListParams): Promise<Set<Uuid>> =>
	new Set(
		(await query_cell_list(deps, { limit: 500, moderator_roles: [], ...params })).map((c) => c.id)
	);

interface ReviewStateCells {
	review_state: string | null;
	public_id: Uuid;
	actor_granted_id: Uuid;
	role_granted_id: Uuid;
	actor_editor_id: Uuid;
	role_editor_id: Uuid;
}

const seed_cells = async (
	deps: QueryDeps,
	owner: Uuid,
	holder: Uuid,
	review_state: string | null
): Promise<ReviewStateCells> => {
	const create = async (visibility: CellVisibility) =>
		(
			await query_cell_create(deps, {
				data: {},
				kind: 'post',
				visibility,
				review_state,
				created_by: owner
			})
		).id;
	const public_id = await create('public');
	const actor_granted_id = await create('private');
	const role_granted_id = await create('private');
	await query_cell_grant_create(deps, {
		cell_id: actor_granted_id,
		level: 'viewer',
		principal: { kind: 'actor', actor_id: holder },
		granted_by: owner
	});
	await query_cell_grant_create(deps, {
		cell_id: role_granted_id,
		level: 'viewer',
		principal: { kind: 'role', role: ROLE, scope_id: null },
		granted_by: owner
	});
	const actor_editor_id = await create('private');
	const role_editor_id = await create('private');
	await query_cell_grant_create(deps, {
		cell_id: actor_editor_id,
		level: 'editor',
		principal: { kind: 'actor', actor_id: holder },
		granted_by: owner
	});
	await query_cell_grant_create(deps, {
		cell_id: role_editor_id,
		level: 'editor',
		principal: { kind: 'role', role: ROLE, scope_id: null },
		granted_by: owner
	});
	return {
		review_state,
		public_id,
		actor_granted_id,
		role_granted_id,
		actor_editor_id,
		role_editor_id
	};
};

describe_db('query_cell_list review_state gating', (get_db) => {
	test('the public and grant arms require review_state admission; owner and admin do not', async () => {
		const deps = { db: get_db() };
		const owner = await seed_actor(deps, 'mod_owner');
		const stranger = await seed_actor(deps, 'mod_stranger');
		const holder = await seed_actor(deps, 'mod_holder');
		const role_holder = await seed_actor(deps, 'mod_role_holder');
		const all: Array<ReviewStateCells> = [];
		for (const review_state of REVIEW_STATES) {
			all.push(await seed_cells(deps, owner, holder, review_state));
		}

		const as_actor = (actor: Uuid | null, roles: Array<string> = []): CellViewer =>
			actor === null
				? CELL_VIEWER_ANONYMOUS
				: {
						kind: 'actor',
						actor_id: actor,
						is_admin: false,
						role_grants: roles.map((role) => ({ role, scope_id: null }))
					};
		const viewer = (actor: Uuid | null): ListParams => ({ viewer: as_actor(actor) });
		const as_role_holder: ListParams = { viewer: as_actor(role_holder, [ROLE]) };
		const anon = await list_ids(deps, viewer(null));
		const strangers = await list_ids(deps, viewer(stranger));
		const holders = await list_ids(deps, viewer(holder));
		const role_holders = await list_ids(deps, as_role_holder);
		const owners = await list_ids(deps, viewer(owner));
		const admins = await list_ids(deps, { viewer: CELL_VIEWER_UNRESTRICTED });
		const shared_with_holder = await list_ids(deps, {
			...viewer(holder),
			shared_with_caller_only: true
		});
		const shared_with_role_holder = await list_ids(deps, {
			...as_role_holder,
			shared_with_caller_only: true
		});

		for (const cells of all) {
			const admitted = cell_review_admits_audience(cells.review_state);
			const editor_admitted = cell_review_admits_editor(cells.review_state);
			const m = String(cells.review_state);
			assert.strictEqual(holders.has(cells.actor_editor_id), editor_admitted, `actor editor ${m}`);
			assert.strictEqual(
				role_holders.has(cells.role_editor_id),
				editor_admitted,
				`role editor ${m}`
			);
			assert.strictEqual(
				shared_with_holder.has(cells.actor_editor_id),
				editor_admitted,
				`shared_with actor editor ${m}`
			);
			assert.strictEqual(
				shared_with_role_holder.has(cells.role_editor_id),
				editor_admitted,
				`shared_with role editor ${m}`
			);
			assert.isFalse(strangers.has(cells.actor_editor_id), `stranger editor ${m}`);
			assert.strictEqual(anon.has(cells.public_id), admitted, `anon public ${m}`);
			assert.strictEqual(strangers.has(cells.public_id), admitted, `stranger public ${m}`);
			assert.isFalse(strangers.has(cells.actor_granted_id), `stranger granted ${m}`);
			assert.strictEqual(holders.has(cells.actor_granted_id), admitted, `actor grant ${m}`);
			assert.strictEqual(role_holders.has(cells.role_granted_id), admitted, `role grant ${m}`);
			assert.strictEqual(
				shared_with_holder.has(cells.actor_granted_id),
				admitted,
				`shared_with actor grant ${m}`
			);
			assert.strictEqual(
				shared_with_role_holder.has(cells.role_granted_id),
				admitted,
				`shared_with role grant ${m}`
			);
			for (const id of [
				cells.public_id,
				cells.actor_granted_id,
				cells.role_granted_id,
				cells.actor_editor_id,
				cells.role_editor_id
			]) {
				assert.isTrue(owners.has(id), `owner reads own ${m}`);
				assert.isTrue(admins.has(id), `admin reads ${m}`);
			}
		}
	});

	test('the steward arm admits the root owner to pending and rejected contributions', async () => {
		const deps = { db: get_db() };
		const root_owner = await seed_actor(deps, 'st_root_owner');
		const other_root_owner = await seed_actor(deps, 'st_other_root_owner');
		const author = await seed_actor(deps, 'st_author');
		const commenter = await seed_actor(deps, 'st_commenter');
		const stranger = await seed_actor(deps, 'st_stranger');
		const create = async (
			owner: Uuid,
			kind: string,
			tree: { parent_id: Uuid; root_id: Uuid } | null,
			review_state: string | null
		) =>
			(
				await query_cell_create(deps, {
					data: {},
					kind,
					visibility: 'private',
					parent_id: tree?.parent_id ?? null,
					root_id: tree?.root_id ?? null,
					review_state,
					created_by: owner
				})
			).id;

		const root = await create(root_owner, 'forum', null, null);
		await create(other_root_owner, 'forum', null, null);
		const posts: Array<{ review_state: string | null; id: Uuid }> = [];
		for (const review_state of REVIEW_STATES) {
			posts.push({
				review_state,
				id: await create(author, 'post', { parent_id: root, root_id: root }, review_state)
			});
		}
		const pending_post = posts.find((p) => p.review_state === 'pending')!.id;
		// nested: another author's pending comment under the pending post — its
		// governing root is the forum, so the forum's owner stewards it and the
		// post's author does not
		const comment = await create(
			commenter,
			'comment',
			{ parent_id: pending_post, root_id: root },
			'pending'
		);

		const viewer = (actor: Uuid): ListParams => ({
			viewer: { kind: 'actor', actor_id: actor, is_admin: false, role_grants: [] },
			root_id: root
		});
		const root_owners = await list_ids(deps, viewer(root_owner));
		for (const { review_state, id } of posts) {
			// an admitted or unreviewed contribution narrowed to private is not
			// stewarded — it reads like any cell its author narrowed
			assert.strictEqual(
				root_owners.has(id),
				cell_review_is_stewardable(review_state),
				`root owner ${String(review_state)}`
			);
		}
		assert.isTrue(root_owners.has(comment), 'root owner reads a nested pending comment');
		assert.strictEqual((await list_ids(deps, viewer(other_root_owner))).size, 0, 'other root');
		assert.strictEqual((await list_ids(deps, viewer(stranger))).size, 0, 'stranger');
		const authors = await list_ids(deps, viewer(author));
		assert.isFalse(
			authors.has(comment),
			"a post's author is not the steward of a comment under it"
		);
		assert.strictEqual(authors.size, posts.length, 'the author reads their own posts');

		const queue = await list_ids(deps, { ...viewer(root_owner), review_state: 'pending' });
		assert.deepStrictEqual(queue, new Set([pending_post, comment]), 'the review_state queue');
		const shared = await list_ids(deps, { ...viewer(root_owner), shared_with_caller_only: true });
		assert.strictEqual(shared.size, 0, 'shared_with has no steward arm');

		// a tombstoned root stewards nothing; its contributions stay live
		assert.isTrue(await query_cell_delete(deps, root, { deleted_by: root_owner }));
		assert.strictEqual(
			(await list_ids(deps, viewer(root_owner))).size,
			0,
			'no steward arm under a deleted root'
		);
		assert.strictEqual((await list_ids(deps, viewer(author))).size, posts.length);
	});

	test('the steward arm admits a moderator of the root, as can_steward_cell does', async () => {
		const deps = { db: get_db() };
		const MODERATOR_ROLE = 'moderator';
		const roles = create_role_registry(
			[
				{ name: 'member', applicable_scope_kinds: ['space'] },
				{ name: MODERATOR_ROLE, scope_authority: 'moderator', applicable_scope_kinds: ['space'] }
			],
			{ scope_kinds: create_scope_kind_registry({ space: create_cell_scope_kind('forum') }) }
		);
		const root_owner = await seed_actor(deps, 'mst_root_owner');
		const author = await seed_actor(deps, 'mst_author');
		const moderator = await seed_actor(deps, 'mst_moderator');
		const create = async (
			owner: Uuid | null,
			kind: string,
			root_id: Uuid | null,
			review_state: string | null
		) =>
			(
				await query_cell_create(deps, {
					data: {},
					kind,
					visibility: 'private',
					parent_id: root_id,
					root_id,
					review_state,
					created_by: owner
				})
			).id;
		const root_a = await create(root_owner, 'forum', null, null);
		const root_b = await create(root_owner, 'forum', null, null);
		// a root with no owner is moderatable
		const root_system = await create(null, 'forum', null, null);
		const cells: Array<Uuid> = [];
		for (const root of [root_a, root_b, root_system]) {
			for (const review_state of REVIEW_STATES) {
				cells.push(await create(author, 'post', root, review_state));
			}
		}
		const in_a = async (review_state: string | null): Promise<Array<Uuid>> => {
			const out: Array<Uuid> = [];
			for (const id of cells) {
				const row = (await query_cell_get(deps, id))!;
				if (row.root_id === root_a && row.review_state === review_state) out.push(id);
			}
			return out;
		};

		const scoped = (
			scope_id: Uuid,
			overrides: TestRoleGrantOverrides = {}
		): TestRoleGrantOverrides => ({
			role: MODERATOR_ROLE,
			scope_kind: 'space',
			scope_id,
			...overrides
		});
		const as_moderator = (grants: Array<TestRoleGrantOverrides>): RequestActorContext => {
			const base = create_test_context(grants.map((g) => ({ actor_id: moderator, ...g })));
			return { ...base, actor: { ...base.actor, id: moderator } };
		};
		const PAST = '2020-01-01T00:00:00Z';
		const callers: Array<[string, RequestActorContext, number]> = [
			// [label, caller, how many of the cells the arm admits]
			['moderator of A', as_moderator([scoped(root_a)]), 2],
			['moderator of the ownerless root', as_moderator([scoped(root_system)]), 2],
			['moderator of B', as_moderator([scoped(root_b)]), 2],
			// the snapshot's load is the gate: a context grant carrying an ended
			// stamp is matched as held, by the SQL arm and the predicate alike
			['a revoked stamp in memory', as_moderator([scoped(root_a, { revoked_at: PAST })]), 2],
			['an expired stamp in memory', as_moderator([scoped(root_a, { expires_at: PAST })]), 2],
			['a global grant row', as_moderator([{ role: MODERATOR_ROLE }]), 0],
			['a role with no scope authority', as_moderator([scoped(root_a, { role: 'member' })]), 0],
			['no grant', as_moderator([]), 0]
		];
		for (const [label, auth, count] of callers) {
			const listed = await list_ids(deps, {
				ids: cells,
				viewer: cell_viewer_from_auth(auth),
				moderator_roles: roles.moderator_roles
			});
			const admitted = new Set<Uuid>();
			for (const id of cells) {
				const row = (await query_cell_get(deps, id))!;
				const root = (await query_cell_get(deps, row.root_id!))!;
				if (can_view_cell(auth, row, []) || can_steward_cell(auth, row, root, roles)) {
					admitted.add(id);
				}
			}
			assert.deepStrictEqual(listed, admitted, `${label}: the SQL arm agrees with the predicate`);
			assert.strictEqual(listed.size, count, label);
		}
		const by_a = await list_ids(deps, {
			ids: cells,
			viewer: cell_viewer_from_auth(as_moderator([scoped(root_a)])),
			moderator_roles: roles.moderator_roles
		});
		assert.deepStrictEqual(
			by_a,
			new Set([...(await in_a('pending')), ...(await in_a('rejected'))]),
			"A's pending and rejected posts"
		);
		// without the registry's moderator roles the arm admits no moderator
		assert.strictEqual(
			(
				await list_ids(deps, {
					ids: cells,
					viewer: cell_viewer_from_auth(as_moderator([scoped(root_a)]))
				})
			).size,
			0,
			'no moderator roles'
		);
	});
});
