/**
 * Focused authz coverage for the `cell_grant_*` verbs.
 *
 * Grant management is manage-tier only (admin / owner). Editor-grant
 * holders may edit a cell's content + relations but cannot create, list,
 * or revoke its grants — they get the IDOR-mask 404, same as a plain
 * viewer. Covers:
 *
 * - editor-grant holders denied on grant create / list / revoke.
 * - owner / admin can create (viewer + editor), list, and revoke.
 * - self-revoke ("leave shared cell") works for one's own actor-grant and
 *   reports `still_admitted: false` when no other path remains.
 * - owner-as-principal and unknown-role are rejected.
 * - an actor-shaped grant names a live actor: a missing actor, a tombstoned
 *   one, and one whose account is deleted (a deleted owner's included) are
 *   one 404 `actor not found` with no data, writing nothing, after the manage
 *   gate — a non-manager gets the same cell mask for a live actor and a
 *   missing one.
 * - a role-shaped grant admits a holder of that role.
 * - a cell whose `review_state` doesn't admit an audience refuses every grant —
 *   owner and admin alike, actor- and role-shaped — after the manage gate.
 * - a mounted `authorize_grant_create` runs only for a manager past the spine's
 *   gates (a non-manager's 404 and an unknown role's 400 never reach it), for a
 *   new grant and a level change alike; its refusal is 403
 *   `cell_grant_not_authorized` with no grant row and no audit row.
 * - a mounted `authorize_grant_revoke` is asked only when the caller neither
 *   manages the cell nor holds the grant, for a role-shaped grant with a scope;
 *   its allow revokes with a `steward: true` audit row, its refusal is the same
 *   404 `cell_grant_not_found` as no callback, and a soft-deleted cell 404s
 *   before it runs.
 *
 * Part of the focused first-pass checklist suite.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	cell_create_action_spec,
	cell_delete_action_spec,
	cell_get_action_spec,
	cell_update_action_spec,
	ERROR_CELL_NOT_FOUND
} from '#lib/auth/cell_action_specs.ts';
import {
	cell_field_set_action_spec,
	type CellFieldName
} from '#lib/auth/cell_field_action_specs.ts';
import {
	cell_item_insert_action_spec,
	type CellItemPosition
} from '#lib/auth/cell_item_action_specs.ts';
import {
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec,
	cell_grant_list_action_spec,
	ERROR_CELL_GRANT_NOT_AUTHORIZED,
	ERROR_CELL_GRANT_NOT_FOUND,
	ERROR_CELL_GRANT_PRINCIPAL_IS_OWNER,
	ERROR_CELL_GRANT_UNADMITTED,
	ERROR_CELL_GRANT_UNKNOWN_ROLE
} from '#lib/auth/cell_grant_action_specs.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import {
	query_account_soft_delete,
	query_actor_soft_delete,
	query_create_actor
} from '#lib/auth/account_queries.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { TestApp, TestAccount } from '#lib/testing/test_app.ts';
import type {
	CellGrantCreateAuthorize,
	CellGrantCreateAuthorizeInput,
	CellGrantRevokeAuthorize,
	CellGrantRevokeAuthorizeInput
} from '#lib/auth/cell_grant_actions.ts';
import { create_cell_test_app, create_cell, call, ROLE_MEMBER } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

const grant_actor = (
	app: TestApp,
	granter: TestAccount,
	cell_id: Uuid,
	level: 'viewer' | 'editor',
	actor_id: Uuid
) =>
	call(
		app,
		cell_grant_create_action_spec,
		{ cell_id, level, principal: { kind: 'actor', actor_id } },
		granter.create_session_headers()
	);

describe_db('cell_grant_actions authz', (get_db) => {
	describe('grant management is manage-tier only', () => {
		test('editor-grant holder cannot create, list, or revoke grants', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'g_owner' });
			const editor = await app.create_account({ username: 'g_editor' });
			const target = await app.create_account({ username: 'g_target' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});

			const e = await grant_actor(app, owner, id, 'editor', editor.actor.id);
			assert.ok(e.ok, JSON.stringify(e));
			const v = await grant_actor(app, owner, id, 'viewer', target.actor.id);
			assert.ok(v.ok, JSON.stringify(v));

			// Editor tries to mint a viewer grant → IDOR-mask 404.
			const mint = await grant_actor(app, editor, id, 'viewer', target.actor.id);
			assert.ok(!mint.ok);
			assert.strictEqual(mint.status, 404);
			assert.strictEqual(error_reason(mint), ERROR_CELL_NOT_FOUND);

			// Editor tries to list grants → 404.
			const list = await call(
				app,
				cell_grant_list_action_spec,
				{ cell_id: id },
				editor.create_session_headers()
			);
			assert.ok(!list.ok);
			assert.strictEqual(list.status, 404);

			// Editor tries to revoke the viewer grant → 404.
			const revoke = await call(
				app,
				cell_grant_revoke_action_spec,
				{ grant_id: v.result.grant.id },
				editor.create_session_headers()
			);
			assert.ok(!revoke.ok);
			assert.strictEqual(revoke.status, 404);
		});

		test('owner can create (viewer + editor), list, and revoke', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'o_owner' });
			const v_target = await app.create_account({ username: 'o_viewer' });
			const e_target = await app.create_account({ username: 'o_editor' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});

			const v = await grant_actor(app, owner, id, 'viewer', v_target.actor.id);
			assert.ok(v.ok, JSON.stringify(v));
			const e = await grant_actor(app, owner, id, 'editor', e_target.actor.id);
			assert.ok(e.ok, JSON.stringify(e));
			assert.strictEqual(e.result.grant.level, 'editor');

			const list = await call(
				app,
				cell_grant_list_action_spec,
				{ cell_id: id },
				owner.create_session_headers()
			);
			assert.ok(list.ok, JSON.stringify(list));
			assert.strictEqual(list.result.grants.length, 2);

			const revoke = await call(
				app,
				cell_grant_revoke_action_spec,
				{ grant_id: e.result.grant.id },
				owner.create_session_headers()
			);
			assert.ok(revoke.ok, JSON.stringify(revoke));
		});

		test('admin can manage grants on another actor’s cell', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'a_owner' });
			const admin = await app.create_account({ username: 'a_admin', roles: [ROLE_ADMIN] });
			const target = await app.create_account({ username: 'a_target' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});

			const g = await grant_actor(app, admin, id, 'viewer', target.actor.id);
			assert.ok(g.ok, JSON.stringify(g));
			const list = await call(
				app,
				cell_grant_list_action_spec,
				{ cell_id: id },
				admin.create_session_headers()
			);
			assert.ok(list.ok, JSON.stringify(list));
			assert.strictEqual(list.result.grants.length, 1);
		});
	});

	describe('self-revoke', () => {
		test('grantee can revoke their own actor grant and loses access', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 's_owner' });
			const viewer = await app.create_account({ username: 's_viewer' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const v = await grant_actor(app, owner, id, 'viewer', viewer.actor.id);
			assert.ok(v.ok, JSON.stringify(v));

			// Viewer can see the cell before revoking.
			const before = await call(app, cell_get_action_spec, { id }, viewer.create_session_headers());
			assert.ok(before.ok, JSON.stringify(before));

			const self_revoke = await call(
				app,
				cell_grant_revoke_action_spec,
				{ grant_id: v.result.grant.id },
				viewer.create_session_headers()
			);
			assert.ok(self_revoke.ok, JSON.stringify(self_revoke));
			assert.strictEqual(self_revoke.result.still_admitted, false);

			// And loses access afterward.
			const after = await call(app, cell_get_action_spec, { id }, viewer.create_session_headers());
			assert.ok(!after.ok);
			assert.strictEqual(after.status, 404);
		});

		test('leaving a rejected cell is not still admitted by a remaining role grant', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'sr_owner' });
			const holder = await app.create_account({ username: 'sr_holder', roles: [ROLE_MEMBER] });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const v = await grant_actor(app, owner, id, 'viewer', holder.actor.id);
			assert.ok(v.ok, JSON.stringify(v));
			const r = await call(
				app,
				cell_grant_create_action_spec,
				{ cell_id: id, level: 'viewer', principal: { kind: 'role', role: ROLE_MEMBER } },
				owner.create_session_headers()
			);
			assert.ok(r.ok, JSON.stringify(r));
			await get_db().query('UPDATE cell SET review_state = $2 WHERE id = $1', [id, 'rejected']);

			const self_revoke = await call(
				app,
				cell_grant_revoke_action_spec,
				{ grant_id: v.result.grant.id },
				holder.create_session_headers()
			);
			assert.ok(self_revoke.ok, JSON.stringify(self_revoke));
			assert.strictEqual(self_revoke.result.still_admitted, false);
		});
	});

	describe('review_state gates the editor grant', () => {
		test('an editor grant stops admitting writes once its cell is rejected', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'mr_owner' });
			const editor = await app.create_account({ username: 'mr_editor' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const other = await create_cell(app, {
				kind: 'note',
				data: {},
				visibility: 'public',
				headers: editor.create_session_headers()
			});
			const e = await grant_actor(app, owner, id, 'editor', editor.actor.id);
			assert.ok(e.ok, JSON.stringify(e));
			const h = editor.create_session_headers();
			const control = await call(app, cell_update_action_spec, { cell_id: id }, h);
			assert.ok(control.ok, JSON.stringify(control));
			await get_db().query('UPDATE cell SET review_state = $2 WHERE id = $1', [id, 'rejected']);

			const results = [
				await call(app, cell_update_action_spec, { cell_id: id }, h),
				await call(
					app,
					cell_field_set_action_spec,
					{ source_id: id, name: 'link' as CellFieldName, target_id: other.id },
					h
				),
				await call(
					app,
					cell_item_insert_action_spec,
					{ parent_id: id, child_id: other.id, position: 'a0' as CellItemPosition },
					h
				),
				await call(app, cell_delete_action_spec, { cell_id: id }, h)
			];
			for (const r of results) {
				assert.ok(!r.ok, JSON.stringify(r));
				assert.strictEqual(r.status, 404);
				assert.strictEqual(error_reason(r), ERROR_CELL_NOT_FOUND);
			}
			const by_owner = await call(
				app,
				cell_update_action_spec,
				{ cell_id: id },
				owner.create_session_headers()
			);
			assert.ok(by_owner.ok, 'the owner keeps the owner arm');
		});

		test("a steward's pre-rejection editor grant: cell_get admits, can_edit is false", async () => {
			const app = await create_cell_test_app(get_db);
			const root_owner = await app.create_account({ username: 'ms_root_owner' });
			const author = await app.create_account({ username: 'ms_author' });
			const root = await create_cell(app, {
				kind: 'forum',
				data: {},
				visibility: 'public',
				headers: root_owner.create_session_headers()
			});
			const post = await call(
				app,
				cell_create_action_spec,
				{ kind: 'post', data: {}, parent_id: root.id, visibility: 'public' },
				author.create_session_headers()
			);
			assert.ok(post.ok, JSON.stringify(post));
			const post_id = post.result.cell.id;
			const e = await grant_actor(app, author, post_id, 'editor', root_owner.actor.id);
			assert.ok(e.ok, JSON.stringify(e));
			await get_db().query('UPDATE cell SET review_state = $2 WHERE id = $1', [
				post_id,
				'rejected'
			]);

			const h = root_owner.create_session_headers();
			const got = await call(app, cell_get_action_spec, { id: post_id }, h);
			assert.ok(got.ok, JSON.stringify(got));
			assert.strictEqual(got.result.can_edit, false);
			const write = await call(app, cell_update_action_spec, { cell_id: post_id }, h);
			assert.ok(!write.ok, JSON.stringify(write));
			assert.strictEqual(write.status, 404);
		});
	});

	describe('principal validity', () => {
		test('owner-as-principal is rejected', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'p_owner' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			// an uppercased owner id is the owner too — `Uuid` lowercases it before
			// the comparison against the stored `created_by`
			for (const actor_id of [owner.actor.id, owner.actor.id.toUpperCase() as Uuid]) {
				const res = await grant_actor(app, owner, id, 'viewer', actor_id);
				assert.ok(!res.ok, actor_id);
				assert.strictEqual(res.status, 400);
				assert.strictEqual(error_reason(res), ERROR_CELL_GRANT_PRINCIPAL_IS_OWNER, actor_id);
			}
		});

		test('unknown role is rejected', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'u_owner' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const res = await call(
				app,
				cell_grant_create_action_spec,
				{ cell_id: id, level: 'viewer', principal: { kind: 'role', role: 'no_such_role' } },
				owner.create_session_headers()
			);
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(error_reason(res), ERROR_CELL_GRANT_UNKNOWN_ROLE);
		});
	});

	describe('the grantee actor must be live', () => {
		const NIL_ACTOR = '00000000-0000-0000-0000-000000000000' as Uuid;
		const ACTOR_NOT_FOUND = {
			code: JSONRPC_ERROR_CODES.not_found,
			message: 'actor not found',
			data: undefined
		};

		const count_rows = async (): Promise<{ grants: number; audits: number }> => {
			const [grants] = await get_db().query<{ n: number }>(
				'SELECT count(*)::int AS n FROM cell_grant'
			);
			const [audits] = await get_db().query<{ n: number }>(
				`SELECT count(*)::int AS n FROM audit_log WHERE event_type = 'cell_grant_create'`
			);
			return { grants: grants!.n, audits: audits!.n };
		};

		/** An actor whose account is deleted, tombstoned as a delete leaves it. */
		const deleted_account_actor = async (username: string): Promise<Uuid> => {
			const db = get_db();
			const gone = await create_test_account_with_actor(db, { username });
			assert.ok(await query_actor_soft_delete({ db }, gone.actor.id, null));
			assert.ok(await query_account_soft_delete({ db }, gone.account.id, null));
			return gone.actor.id;
		};

		test('a missing actor and a deleted account’s actor are refused alike, writing nothing', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'l_owner' });
			const live = await app.create_account({ username: 'l_live' });
			const gone_actor_id = await deleted_account_actor('l_gone');
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const before = await count_rows();

			const missing = await grant_actor(app, owner, id, 'viewer', NIL_ACTOR);
			assert.ok(!missing.ok);
			assert.strictEqual(missing.status, 404);
			assert.deepStrictEqual(missing.error, ACTOR_NOT_FOUND, 'not_found with no data');
			const gone = await grant_actor(app, owner, id, 'viewer', gone_actor_id);
			assert.ok(!gone.ok);
			assert.strictEqual(gone.status, 404);
			assert.deepStrictEqual(gone.error, missing.error, 'no tombstone oracle');
			assert.deepStrictEqual(await count_rows(), before, 'no grant and no audit row');

			const granted = await grant_actor(app, owner, id, 'viewer', live.actor.id);
			assert.ok(granted.ok, JSON.stringify(granted));
		});

		test('a tombstoned actor of a live account is refused as a missing one', async () => {
			const app = await create_cell_test_app(get_db, {
				exclude_db_invariants: {
					actor_tombstone_disagrees_with_account:
						'the test tombstones one actor of a live account by query'
				}
			});
			const owner = await app.create_account({ username: 't_owner' });
			const grantee = await app.create_account({ username: 't_grantee' });
			const second = await query_create_actor({ db: get_db() }, grantee.account.id, 'second');
			assert.ok(await query_actor_soft_delete({ db: get_db() }, second.id, null));
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const res = await grant_actor(app, owner, id, 'viewer', second.id);
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 404);
			assert.deepStrictEqual(res.error, ACTOR_NOT_FOUND);
		});

		test('a non-manager gets the cell mask whether or not the actor exists', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'm_owner' });
			const stranger = await app.create_account({ username: 'm_stranger' });
			const editor = await app.create_account({ username: 'm_editor' });
			const target = await app.create_account({ username: 'm_target' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			assert.ok((await grant_actor(app, owner, id, 'editor', editor.actor.id)).ok);
			for (const caller of [stranger, editor]) {
				const live = await grant_actor(app, caller, id, 'viewer', target.actor.id);
				const missing = await grant_actor(app, caller, id, 'viewer', NIL_ACTOR);
				assert.ok(!live.ok && !missing.ok);
				assert.strictEqual(live.status, 404);
				assert.strictEqual(error_reason(live), ERROR_CELL_NOT_FOUND);
				assert.strictEqual(missing.status, live.status);
				assert.deepStrictEqual(missing.error, live.error, 'byte-identical answers');
			}
		});

		test('an admin granting to a deleted owner’s actor gets the actor refusal, not the owner’s', async () => {
			const app = await create_cell_test_app(get_db);
			const admin = await app.create_account({ username: 'd_admin', roles: [ROLE_ADMIN] });
			const db = get_db();
			const owner = await create_test_account_with_actor(db, { username: 'd_owner' });
			// a cell the owner made, then the owner deleted: admin-managed
			const [cell] = await db.query<{ id: Uuid }>(
				`INSERT INTO cell (kind, data, created_by) VALUES ('note', '{}'::jsonb, $1) RETURNING id`,
				[owner.actor.id]
			);
			assert.ok(await query_actor_soft_delete({ db }, owner.actor.id, null));
			assert.ok(await query_account_soft_delete({ db }, owner.account.id, null));
			const res = await grant_actor(app, admin, cell!.id, 'viewer', owner.actor.id);
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 404);
			assert.deepStrictEqual(res.error, ACTOR_NOT_FOUND);
		});
	});

	describe('grant on an unadmitted contribution', () => {
		test('pending and rejected markers refuse every grant after the manage gate', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'm_owner' });
			const admin = await app.create_account({ username: 'm_admin', roles: [ROLE_ADMIN] });
			const stranger = await app.create_account({ username: 'm_stranger' });
			const target = await app.create_account({ username: 'm_target' });
			const { id } = await create_cell(app, {
				kind: 'post',
				data: {},
				headers: owner.create_session_headers()
			});
			const set_review_state = (review_state: string | null) =>
				get_db().query(`UPDATE cell SET review_state = $2 WHERE id = $1`, [id, review_state]);
			const grant_role = (granter: typeof owner) =>
				call(
					app,
					cell_grant_create_action_spec,
					{ cell_id: id, level: 'viewer', principal: { kind: 'role', role: ROLE_MEMBER } },
					granter.create_session_headers()
				);

			for (const review_state of ['pending', 'rejected']) {
				await set_review_state(review_state);
				for (const granter of [owner, admin]) {
					const actor_shaped = await grant_actor(app, granter, id, 'viewer', target.actor.id);
					assert.ok(!actor_shaped.ok, review_state);
					assert.strictEqual(actor_shaped.status, 403, review_state);
					assert.strictEqual(error_reason(actor_shaped), ERROR_CELL_GRANT_UNADMITTED);
					const role_shaped = await grant_role(granter);
					assert.ok(!role_shaped.ok, review_state);
					assert.strictEqual(role_shaped.status, 403, review_state);
					assert.strictEqual(error_reason(role_shaped), ERROR_CELL_GRANT_UNADMITTED);
				}
				// A non-manager keeps the 404 mask — the refusal comes after it.
				const masked = await grant_actor(app, stranger, id, 'viewer', target.actor.id);
				assert.strictEqual(masked.status, 404, review_state);
				assert.strictEqual(error_reason(masked), ERROR_CELL_NOT_FOUND);
			}
			const listed = await call(
				app,
				cell_grant_list_action_spec,
				{ cell_id: id },
				owner.create_session_headers()
			);
			assert.ok(listed.ok, JSON.stringify(listed));
			assert.strictEqual(listed.result.grants.length, 0, 'no refused grant wrote a row');

			for (const review_state of ['admitted', null]) {
				await set_review_state(review_state);
				const actor_shaped = await grant_actor(app, owner, id, 'viewer', target.actor.id);
				assert.ok(actor_shaped.ok, JSON.stringify(actor_shaped));
				const role_shaped = await grant_role(admin);
				assert.ok(role_shaped.ok, JSON.stringify(role_shaped));
			}
		});
	});

	describe('role-shaped grant', () => {
		test('a role grant admits a holder of that role', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'role_owner' });
			const member = await app.create_account({ username: 'role_member', roles: [ROLE_MEMBER] });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});

			const g = await call(
				app,
				cell_grant_create_action_spec,
				{ cell_id: id, level: 'viewer', principal: { kind: 'role', role: ROLE_MEMBER } },
				owner.create_session_headers()
			);
			assert.ok(g.ok, JSON.stringify(g));

			const got = await call(app, cell_get_action_spec, { id }, member.create_session_headers());
			assert.ok(got.ok, JSON.stringify(got));
			assert.strictEqual(got.result.cell.id, id);
		});
	});

	describe('authorize_grant_create', () => {
		/** A grant authorizer answering `allow`, recording what it saw. */
		const recording = (allow: boolean) => {
			const seen: Array<CellGrantCreateAuthorizeInput> = [];
			const authorize: CellGrantCreateAuthorize = (_auth, input) => {
				seen.push(input);
				return Promise.resolve(allow);
			};
			return { authorize, seen };
		};

		const count_rows = async (): Promise<{ grants: number; audits: number }> => {
			const [grants] = await get_db().query<{ n: number }>(
				'SELECT count(*)::int AS n FROM cell_grant'
			);
			const [audits] = await get_db().query<{ n: number }>(
				`SELECT count(*)::int AS n FROM audit_log WHERE event_type = 'cell_grant_create'`
			);
			return { grants: grants!.n, audits: audits!.n };
		};

		test('it gates a manager after the spine gates, and a refusal writes nothing', async () => {
			const deny = recording(false);
			const app = await create_cell_test_app(get_db, {
				authorize_grant_create: deny.authorize
			});
			const owner = await app.create_account({ username: 'ga_owner' });
			const stranger = await app.create_account({ username: 'ga_stranger' });
			const target = await app.create_account({ username: 'ga_target' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const before = await count_rows();

			const masked = await grant_actor(app, stranger, id, 'viewer', target.actor.id);
			assert.strictEqual(error_reason(masked), ERROR_CELL_NOT_FOUND);
			const unknown_role = await call(
				app,
				cell_grant_create_action_spec,
				{ cell_id: id, level: 'viewer', principal: { kind: 'role', role: 'nobody' } },
				owner.create_session_headers()
			);
			assert.strictEqual(error_reason(unknown_role), ERROR_CELL_GRANT_UNKNOWN_ROLE);
			assert.strictEqual(deny.seen.length, 0, 'the hook sees only managers past the gates');

			const refused = await grant_actor(app, owner, id, 'viewer', target.actor.id);
			assert.ok(!refused.ok);
			assert.strictEqual(error_reason(refused), ERROR_CELL_GRANT_NOT_AUTHORIZED);
			assert.deepStrictEqual(deny.seen, [
				{
					cell_id: id,
					cell_created_by: owner.actor.id,
					level: 'viewer',
					principal: { kind: 'actor', actor_id: target.actor.id }
				}
			]);
			assert.deepStrictEqual(await count_rows(), before, 'no grant and no audit row');
		});

		test('a level change goes through it, and an allow writes', async () => {
			const allow = recording(true);
			const app = await create_cell_test_app(get_db, {
				authorize_grant_create: allow.authorize
			});
			const owner = await app.create_account({ username: 'gb_owner' });
			const target = await app.create_account({ username: 'gb_target' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const first = await grant_actor(app, owner, id, 'viewer', target.actor.id);
			assert.ok(first.ok, JSON.stringify(first));
			const upserted = await grant_actor(app, owner, id, 'editor', target.actor.id);
			assert.ok(upserted.ok, JSON.stringify(upserted));
			assert.strictEqual(upserted.result.grant.level, 'editor');
			assert.deepStrictEqual(
				allow.seen.map((i) => i.level),
				['viewer', 'editor']
			);
		});
	});
	describe('authorize_grant_revoke', () => {
		/** A revoke authorizer answering `allow`, recording what it saw. */
		const recording = (allow: boolean) => {
			const seen: Array<CellGrantRevokeAuthorizeInput> = [];
			const authorize: CellGrantRevokeAuthorize = (_auth, input) => {
				seen.push(input);
				return Promise.resolve(allow);
			};
			return { authorize, seen };
		};

		const SCOPE_ID = '44444444-4444-4444-8444-444444444444' as Uuid;

		const grant = async (
			app: TestApp,
			owner: TestAccount,
			cell_id: Uuid,
			principal:
				{ kind: 'actor'; actor_id: Uuid } | { kind: 'role'; role: string; scope_id?: Uuid | null }
		): Promise<Uuid> => {
			const res = await call(
				app,
				cell_grant_create_action_spec,
				{ cell_id, level: 'viewer', principal },
				owner.create_session_headers()
			);
			assert.ok(res.ok, JSON.stringify(res));
			return res.result.grant.id;
		};

		const revoke = (app: TestApp, caller: TestAccount, grant_id: Uuid) =>
			call(app, cell_grant_revoke_action_spec, { grant_id }, caller.create_session_headers());

		const grant_exists = async (grant_id: Uuid): Promise<boolean> =>
			(await get_db().query('SELECT 1 FROM cell_grant WHERE id = $1', [grant_id])).length > 0;

		/** The `cell_grant_revoke` audit rows' metadata, oldest first. */
		const revoke_audits = async (): Promise<Array<Record<string, unknown>>> =>
			(
				await get_db().query<{ metadata: Record<string, unknown> }>(
					`SELECT metadata FROM audit_log WHERE event_type = 'cell_grant_revoke' ORDER BY seq`
				)
			).map((r) => r.metadata);

		test('unmounted, a would-be steward gets the 404 mask', async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'rv_none_owner' });
			const steward = await app.create_account({ username: 'rv_none_steward' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const grant_id = await grant(app, owner, id, {
				kind: 'role',
				role: ROLE_MEMBER,
				scope_id: SCOPE_ID
			});
			const res = await revoke(app, steward, grant_id);
			assert.strictEqual(error_reason(res), ERROR_CELL_GRANT_NOT_FOUND);
			assert.ok(await grant_exists(grant_id));
		});

		test('an allow revokes, audited `steward: true`, after asking with the grant', async () => {
			const allow = recording(true);
			const app = await create_cell_test_app(get_db, {
				authorize_grant_revoke: allow.authorize
			});
			const owner = await app.create_account({ username: 'rv_allow_owner' });
			const steward = await app.create_account({ username: 'rv_allow_steward' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const grant_id = await grant(app, owner, id, {
				kind: 'role',
				role: ROLE_MEMBER,
				scope_id: SCOPE_ID
			});
			const res = await revoke(app, steward, grant_id);
			assert.ok(res.ok, JSON.stringify(res));
			assert.deepStrictEqual(res.result, { ok: true, still_admitted: false });
			assert.ok(!(await grant_exists(grant_id)), 'the grant is gone');
			assert.deepStrictEqual(allow.seen, [
				{
					grant_id,
					cell_id: id,
					cell_created_by: owner.actor.id,
					role: ROLE_MEMBER,
					scope_id: SCOPE_ID,
					level: 'viewer'
				}
			]);
			const audits = await revoke_audits();
			assert.strictEqual(audits.length, 1);
			assert.strictEqual(audits[0]!.steward, true);
			assert.strictEqual(audits[0]!.grant_id, grant_id);
			assert.ok(!('self' in audits[0]!));
		});

		test('a steward revoke deletes only the grant at the level the callback judged', async () => {
			// stands in for a concurrent `cell_grant_create` upsert landing between
			// the callback's read and the delete — it writes through the request's
			// own handle, which a real callback must never do
			const raced: CellGrantRevokeAuthorize = async (_auth, input, ctx) => {
				await ctx.db.query(`UPDATE cell_grant SET level = 'editor' WHERE id = $1`, [
					input.grant_id
				]);
				return true;
			};
			const app = await create_cell_test_app(get_db, { authorize_grant_revoke: raced });
			const owner = await app.create_account({ username: 'rv_race_owner' });
			const steward = await app.create_account({ username: 'rv_race_steward' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const grant_id = await grant(app, owner, id, {
				kind: 'role',
				role: ROLE_MEMBER,
				scope_id: SCOPE_ID
			});
			const res = await revoke(app, steward, grant_id);
			assert.strictEqual(error_reason(res), ERROR_CELL_GRANT_NOT_FOUND);
			assert.ok(await grant_exists(grant_id), 'the grant is kept');
			assert.strictEqual((await revoke_audits()).length, 0, 'no audit row');
			// the callback's UPDATE rode the request transaction, so the refusal
			// rolled it back with everything else
			const rows = await get_db().query<{ level: string }>(
				'SELECT level FROM cell_grant WHERE id = $1',
				[grant_id]
			);
			assert.strictEqual(rows[0]?.level, 'viewer', "the callback's level change rolled back");
		});

		test('a refusal is the 404 mask — no audit row, the grant kept', async () => {
			const deny = recording(false);
			const app = await create_cell_test_app(get_db, {
				authorize_grant_revoke: deny.authorize
			});
			const owner = await app.create_account({ username: 'rv_deny_owner' });
			const stranger = await app.create_account({ username: 'rv_deny_stranger' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				visibility: 'public',
				headers: owner.create_session_headers()
			});
			const grant_id = await grant(app, owner, id, {
				kind: 'role',
				role: ROLE_MEMBER,
				scope_id: SCOPE_ID
			});
			const res = await revoke(app, stranger, grant_id);
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 404);
			assert.strictEqual(error_reason(res), ERROR_CELL_GRANT_NOT_FOUND);
			assert.strictEqual(deny.seen.length, 1);
			assert.ok(await grant_exists(grant_id), 'the grant is kept');
			assert.deepStrictEqual(await revoke_audits(), [], 'no audit row');
		});

		test('fenced: actor-shaped, scopeless, manager, self, and deleted-cell revokes never ask', async () => {
			const allow = recording(true);
			const app = await create_cell_test_app(get_db, {
				authorize_grant_revoke: allow.authorize
			});
			const owner = await app.create_account({ username: 'rv_fence_owner' });
			const stranger = await app.create_account({ username: 'rv_fence_stranger' });
			const holder = await app.create_account({ username: 'rv_fence_holder' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});

			const actor_shaped = await grant(app, owner, id, {
				kind: 'actor',
				actor_id: holder.actor.id
			});
			const scopeless = await grant(app, owner, id, { kind: 'role', role: ROLE_MEMBER });
			for (const grant_id of [actor_shaped, scopeless]) {
				const res = await revoke(app, stranger, grant_id);
				assert.strictEqual(error_reason(res), ERROR_CELL_GRANT_NOT_FOUND);
			}
			assert.strictEqual(allow.seen.length, 0, 'neither grant shape reaches the callback');

			// self-revoke and a manager's revoke take their own paths
			const left = await revoke(app, holder, actor_shaped);
			assert.ok(left.ok, JSON.stringify(left));
			const scoped = await grant(app, owner, id, {
				kind: 'role',
				role: ROLE_MEMBER,
				scope_id: SCOPE_ID
			});
			const managed = await revoke(app, owner, scoped);
			assert.ok(managed.ok, JSON.stringify(managed));
			assert.strictEqual(allow.seen.length, 0, 'a self-revoker and a manager never consult it');
			const audits = await revoke_audits();
			assert.strictEqual(audits.length, 2);
			assert.strictEqual(audits[0]!.self, true);
			for (const audit of audits) assert.ok(!('steward' in audit), JSON.stringify(audit));

			// a soft-deleted cell 404s before the callback
			const doomed = await grant(app, owner, id, {
				kind: 'role',
				role: ROLE_MEMBER,
				scope_id: SCOPE_ID
			});
			const deleted = await call(
				app,
				cell_delete_action_spec,
				{ cell_id: id },
				owner.create_session_headers()
			);
			assert.ok(deleted.ok, JSON.stringify(deleted));
			const gone = await revoke(app, stranger, doomed);
			assert.strictEqual(error_reason(gone), ERROR_CELL_GRANT_NOT_FOUND);
			assert.strictEqual(allow.seen.length, 0, 'a deleted cell never reaches the callback');
		});
	});
});
