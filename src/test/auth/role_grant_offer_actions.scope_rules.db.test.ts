/**
 * The scope rules the spine holds every scoped grant and offer to, whatever
 * the mounting's `authorize` decides (`auth/grant_scope.ts`):
 *
 * - **the kind applies** — `role_grant_offer_create` and `role_grant_assign`
 *   refuse an unregistered kind, one the role doesn't list, or the global
 *   scope for a role with a scope authority, 400
 *   `role_grant_scope_kind_not_applicable`, before the callback runs;
 * - **the scope exists** — both refuse a scope its kind's `exists` denies, 404
 *   `role_grant_scope_not_found`, after the callback admits the grant (a
 *   refused caller gets the callback's 403 and never learns the scope's state);
 * - **a pending offer is held to both again** — the accept refuses an offer
 *   whose scope is gone (404, audited, left pending) or whose kind the role no
 *   longer lists (403, as a grantor that can't confer it), and a grant revoke
 *   supersedes the revokee's outgoing offers at a dead scope, the self-service
 *   disable's revoke included; a resolver that throws aborts the revoke.
 *
 * Twin of the Rust `fuz_auth` scope-rule cases.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';

import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import { create_role_registry, ROLE_ADMIN, type RoleRegistry } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry, type ScopeExists } from '#lib/auth/scope_kind_schema.ts';
import { GRANT_PATH_ADMIN, GRANT_PATH_SELF_SERVICE } from '#lib/auth/grant_path_schema.ts';
import { query_role_grant_offer_create } from '#lib/auth/role_grant_offer_queries.ts';
import type { RoleGrantOfferCreateAuthorize } from '#lib/auth/role_grant_offer_actions.ts';
import { create_self_service_role_actions } from '#lib/auth/self_service_role_actions.ts';
import { create_admin_actions } from '#lib/auth/admin_actions.ts';
import { admin_account_list_action_spec } from '#lib/auth/admin_action_specs.ts';
import { self_service_role_set_action_spec } from '#lib/auth/self_service_role_action_specs.ts';
import {
	ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED,
	ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE,
	ERROR_ROLE_GRANT_SCOPE_NOT_FOUND,
	role_grant_assign_action_spec,
	role_grant_offer_accept_action_spec,
	role_grant_offer_create_action_spec,
	role_grant_revoke_action_spec
} from '#lib/auth/role_grant_offer_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { create_test_role_grant_direct } from '#lib/testing/db_entities.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import type { Db } from '#lib/db/db.ts';
import { describe_db } from '../auth_db_default.ts';
import {
	RPC_PATH,
	create_app_role_route_specs,
	session_cookie_name
} from './role_grant_offer_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';

type TestAccount = Awaited<ReturnType<TestApp['create_account']>>;

/** Applies at `space`. */
const SCOPED_ROLE = 'member';
/** Global-only: lists no scope kind. Self-service too, for the disable's re-check. */
const GLOBAL_ROLE = 'helper';
/** A scope authority, so scoped-only: applies at the cell-backed `forum`. */
const MODERATOR_ROLE = 'moderator';

/**
 * A `space` kind whose scopes are the ids in `live`, a `room` kind no role
 * lists, and a cell-backed `forum` kind whose every scope exists. `calls`
 * counts the `space` resolver's runs; `fail` makes it throw.
 */
const create_world = () => {
	const live: Set<Uuid> = new Set();
	const state = { calls: 0, fail: false };
	const exists: ScopeExists = async (_deps, scope_id) => {
		state.calls++;
		if (state.fail) throw new Error('scope resolver down');
		return live.has(scope_id);
	};
	const roles: RoleRegistry = create_role_registry(
		[
			{ name: SCOPED_ROLE, grant_paths: [GRANT_PATH_ADMIN], applicable_scope_kinds: ['space'] },
			{ name: GLOBAL_ROLE, grant_paths: [GRANT_PATH_ADMIN, GRANT_PATH_SELF_SERVICE] },
			{
				name: MODERATOR_ROLE,
				grant_paths: [GRANT_PATH_ADMIN],
				applicable_scope_kinds: ['forum'],
				scope_authority: 'moderator'
			}
		],
		{
			scope_kinds: create_scope_kind_registry({
				space: { exists },
				room: { exists: async () => true },
				forum: { exists: async () => true, cell_kind: 'forum' }
			})
		}
	);
	return { live, state, roles };
};

describe_db('role_grant_offer_actions.scope_rules', (get_db) => {
	const setup = async (options: { authorize?: RoleGrantOfferCreateAuthorize } = {}) => {
		const world = create_world();
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: create_app_role_route_specs({
				roles: world.roles,
				...options,
				extra_actions: (ctx) =>
					create_self_service_role_actions(ctx.deps, {
						eligible_roles: [GLOBAL_ROLE],
						roles: world.roles,
						authorize: options.authorize
					})
			}),
			db: get_db()
		});
		const recipient = await test_app.create_account({ username: 'scope_recipient' });
		return { ...world, test_app, recipient, db: get_db() };
	};

	const create = (
		test_app: TestApp,
		recipient: TestAccount,
		role: string,
		scope_kind: string | null,
		scope_id: Uuid | null
	) =>
		rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: role_grant_offer_create_action_spec,
			params: { to_account_id: recipient.account.id, role, scope_kind, scope_id },
			headers: test_app.create_session_headers()
		});

	const assign = (
		test_app: TestApp,
		recipient: TestAccount,
		role: string,
		scope_kind: string | null,
		scope_id: Uuid | null
	) =>
		rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: role_grant_assign_action_spec,
			params: { to_account_id: recipient.account.id, role, scope_kind, scope_id },
			headers: test_app.create_session_headers()
		});

	const accept = (test_app: TestApp, recipient: TestAccount, offer_id: Uuid) =>
		rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: role_grant_offer_accept_action_spec,
			params: { offer_id },
			headers: recipient.create_session_headers()
		});

	const failure_count = async (db: Db, event_type: string): Promise<number> =>
		(
			await db.query<{ id: string }>(
				`SELECT id FROM audit_log WHERE event_type = $1 AND outcome = 'failure'`,
				[event_type]
			)
		).length;

	const offer_state = async (db: Db, offer_id: Uuid) =>
		(await db.query_one<{ accepted_at: string | null; superseded_at: string | null }>(
			`SELECT accepted_at, superseded_at FROM role_grant_offer WHERE id = $1`,
			[offer_id]
		))!;

	/** A pending offer written past the create verb, as a direct writer would. */
	const write_offer = async (
		db: Db,
		from_actor_id: Uuid,
		recipient: TestAccount,
		role: string,
		scope_kind: string | null,
		scope_id: Uuid | null
	): Promise<Uuid> =>
		(
			await query_role_grant_offer_create(
				{ db },
				{
					from_actor_id,
					to_account_id: recipient.account.id,
					role,
					scope_kind,
					scope_id,
					message: null,
					expires_at: new Date(Date.now() + 60 * 60 * 1000)
				}
			)
		).id;

	for (const [verb, call, event_type] of [
		['role_grant_offer_create', create, 'role_grant_offer_create'],
		['role_grant_assign', assign, 'role_grant_create']
	] as const) {
		test(`${verb}: an unregistered kind is refused before the callback and any read`, async () => {
			let authorize_calls = 0;
			const { test_app, recipient, db, state } = await setup({
				authorize: () => {
					authorize_calls++;
					return true;
				}
			});
			const res = await call(test_app, recipient, SCOPED_ROLE, 'classroom', create_uuid());
			assert.ok(!res.ok);
			assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
			assert.strictEqual(error_reason(res), ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE);
			assert.strictEqual(authorize_calls, 0, 'no consumer policy can admit it');
			assert.strictEqual(state.calls, 0, 'no resolver read');
			assert.strictEqual(await failure_count(db, event_type), 1, 'audited');
		});

		test(`${verb}: a registered kind the role doesn't list is refused`, async () => {
			const { test_app, recipient, live } = await setup({ authorize: () => true });
			const scope_id = create_uuid();
			live.add(scope_id);
			for (const [role, kind] of [
				[SCOPED_ROLE, 'room'],
				[GLOBAL_ROLE, 'space']
			] as const) {
				const res = await call(test_app, recipient, role, kind, scope_id);
				assert.ok(!res.ok, `${role} at ${kind}`);
				assert.strictEqual(error_reason(res), ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE);
			}
		});

		test(`${verb}: a global grant of a scope-authority role is refused before the callback`, async () => {
			let authorize_calls = 0;
			const { test_app, recipient, db } = await setup({
				authorize: () => {
					authorize_calls++;
					return true;
				}
			});
			const res = await call(test_app, recipient, MODERATOR_ROLE, null, null);
			assert.ok(!res.ok);
			assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
			assert.strictEqual(error_reason(res), ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE);
			assert.strictEqual(authorize_calls, 0, 'no consumer policy can admit it');
			assert.strictEqual(await failure_count(db, event_type), 1, 'audited');
			// at its kind, the role is granted
			const scoped = await call(test_app, recipient, MODERATOR_ROLE, 'forum', create_uuid());
			assert.ok(scoped.ok, JSON.stringify(scoped));
			assert.strictEqual(authorize_calls, 1);
		});

		test(`${verb}: a scope that doesn't exist is not found, whatever the callback says`, async () => {
			const { test_app, recipient, db } = await setup({ authorize: () => true });
			const res = await call(test_app, recipient, SCOPED_ROLE, 'space', create_uuid());
			assert.ok(!res.ok);
			assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.not_found);
			assert.strictEqual(error_reason(res), ERROR_ROLE_GRANT_SCOPE_NOT_FOUND);
			assert.strictEqual(await failure_count(db, event_type), 1, 'audited');
		});

		test(`${verb}: a caller the callback refuses never reaches the scope`, async () => {
			const { test_app, recipient, state } = await setup({ authorize: () => false });
			const res = await call(test_app, recipient, SCOPED_ROLE, 'space', create_uuid());
			assert.ok(!res.ok);
			assert.strictEqual(error_reason(res), ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED);
			assert.strictEqual(state.calls, 0, 'the scope is not read for a refused caller');
		});

		test(`${verb}: a live scope at an applicable kind passes, and a global grant reads no scope`, async () => {
			const { test_app, recipient, live, state } = await setup();
			const scope_id = create_uuid();
			live.add(scope_id);
			const scoped = await call(test_app, recipient, SCOPED_ROLE, 'space', scope_id);
			assert.ok(scoped.ok, JSON.stringify(scoped));
			assert.strictEqual(state.calls, 1);
			const global = await call(test_app, recipient, SCOPED_ROLE, null, null);
			assert.ok(global.ok, JSON.stringify(global));
			assert.strictEqual(state.calls, 1, 'a global grant has no scope to check');
		});
	}

	test('accept refuses an offer whose scope is gone: 404, audited, left pending', async () => {
		const { test_app, recipient, live, db } = await setup();
		const scope_id = create_uuid();
		live.add(scope_id);
		const created = await create(test_app, recipient, SCOPED_ROLE, 'space', scope_id);
		assert.ok(created.ok, JSON.stringify(created));
		const offer_id = created.result.offer.id;
		live.delete(scope_id);
		const res = await accept(test_app, recipient, offer_id);
		assert.ok(!res.ok);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.not_found);
		assert.strictEqual(error_reason(res), ERROR_ROLE_GRANT_SCOPE_NOT_FOUND);
		const state = await offer_state(db, offer_id);
		assert.strictEqual(state.accepted_at, null, 'nothing minted');
		assert.strictEqual(state.superseded_at, null, 'the offer stays pending');
		const failures = await db.query<{ metadata: Record<string, unknown> }>(
			`SELECT metadata FROM audit_log
			 WHERE event_type = 'role_grant_offer_accept' AND outcome = 'failure'`
		);
		assert.deepEqual(
			failures.map((f) => f.metadata),
			[{ offer_id, role: SCOPED_ROLE, scope_id, reason: ERROR_ROLE_GRANT_SCOPE_NOT_FOUND }]
		);
		// the scope back, the same offer accepts
		live.add(scope_id);
		const again = await accept(test_app, recipient, offer_id);
		assert.ok(again.ok, JSON.stringify(again));
	});

	test("accept refuses an offer at a kind its role doesn't list, as an unconferrable one", async () => {
		const { test_app, recipient, db } = await setup();
		const scope_id = create_uuid();
		const offer_id = await write_offer(
			db,
			test_app.backend.actor.id,
			recipient,
			SCOPED_ROLE,
			'room',
			scope_id
		);
		const res = await accept(test_app, recipient, offer_id);
		assert.ok(!res.ok);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.forbidden);
		assert.strictEqual(error_reason(res), ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED);
	});

	test('accept refuses a global offer of a scope-authority role, as an unconferrable one', async () => {
		const { test_app, recipient, db } = await setup();
		const offer_id = await write_offer(
			db,
			test_app.backend.actor.id,
			recipient,
			MODERATOR_ROLE,
			null,
			null
		);
		const res = await accept(test_app, recipient, offer_id);
		assert.ok(!res.ok);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.forbidden);
		assert.strictEqual(error_reason(res), ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED);
		assert.strictEqual((await offer_state(db, offer_id)).accepted_at, null, 'nothing minted');
	});

	test("a revoke supersedes the revokee's global offer of a scope-authority role", async () => {
		const { test_app, recipient, db } = await setup();
		const grantor = await test_app.create_account({ username: 'scope_grantor_moderator' });
		await create_test_role_grant_direct(db, {
			actor_id: grantor.actor.id,
			role: ROLE_ADMIN,
			granted_by: null
		});
		const helper = await create_test_role_grant_direct(db, {
			actor_id: grantor.actor.id,
			role: GLOBAL_ROLE,
			granted_by: null
		});
		const global = await write_offer(db, grantor.actor.id, recipient, MODERATOR_ROLE, null, null);
		const scoped = await write_offer(
			db,
			grantor.actor.id,
			recipient,
			MODERATOR_ROLE,
			'forum',
			create_uuid()
		);
		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: role_grant_revoke_action_spec,
			params: { actor_id: grantor.actor.id, role_grant_id: helper.id },
			headers: test_app.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		assert.ok((await offer_state(db, global)).superseded_at, 'the global offer ends');
		assert.strictEqual(
			(await offer_state(db, scoped)).superseded_at,
			null,
			'the scoped offer stays pending'
		);
	});

	test('admin_account_list omits a scope-authority role from grantable_roles', async () => {
		const { roles } = create_world();
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: create_app_role_route_specs({
				roles,
				extra_actions: (ctx) =>
					create_admin_actions(ctx.deps, { roles, login_account_rate_limiter: null })
			}),
			db: get_db()
		});
		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: admin_account_list_action_spec,
			params: {},
			headers: test_app.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		assert.deepEqual([...res.result.grantable_roles].sort(), [
			ROLE_ADMIN,
			GLOBAL_ROLE,
			SCOPED_ROLE
		]);
	});

	test("a revoke supersedes the revokee's outgoing offers at a dead scope", async () => {
		const { test_app, recipient, live, db } = await setup();
		const grantor = await test_app.create_account({ username: 'scope_grantor' });
		await create_test_role_grant_direct(db, {
			actor_id: grantor.actor.id,
			role: ROLE_ADMIN,
			granted_by: null
		});
		const helper = await create_test_role_grant_direct(db, {
			actor_id: grantor.actor.id,
			role: GLOBAL_ROLE,
			granted_by: null
		});
		const dead = create_uuid();
		const alive = create_uuid();
		live.add(alive);
		const at_dead = await write_offer(db, grantor.actor.id, recipient, SCOPED_ROLE, 'space', dead);
		const at_alive = await write_offer(
			db,
			grantor.actor.id,
			recipient,
			SCOPED_ROLE,
			'space',
			alive
		);
		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: role_grant_revoke_action_spec,
			params: { actor_id: grantor.actor.id, role_grant_id: helper.id },
			headers: test_app.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		assert.ok((await offer_state(db, at_dead)).superseded_at, 'the dead scope ends');
		assert.strictEqual(
			(await offer_state(db, at_alive)).superseded_at,
			null,
			'the live scope stays pending'
		);
	});

	test("a self-service disable supersedes the caller's outgoing offers at a dead scope", async () => {
		const { test_app, recipient, live, db } = await setup();
		const grantor = await test_app.create_account({ username: 'scope_grantor_self' });
		await create_test_role_grant_direct(db, {
			actor_id: grantor.actor.id,
			role: ROLE_ADMIN,
			granted_by: null
		});
		const set = (enabled: boolean) =>
			rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: self_service_role_set_action_spec,
				params: { role: GLOBAL_ROLE, enabled },
				headers: grantor.create_session_headers()
			});
		const enabled = await set(true);
		assert.ok(enabled.ok, JSON.stringify(enabled));
		const dead = create_uuid();
		const alive = create_uuid();
		live.add(alive);
		const at_dead = await write_offer(db, grantor.actor.id, recipient, SCOPED_ROLE, 'space', dead);
		const at_alive = await write_offer(
			db,
			grantor.actor.id,
			recipient,
			SCOPED_ROLE,
			'space',
			alive
		);
		const disabled = await set(false);
		assert.ok(disabled.ok, JSON.stringify(disabled));
		assert.strictEqual(disabled.result.changed, true);
		assert.ok((await offer_state(db, at_dead)).superseded_at, 'the dead scope ends');
		assert.strictEqual(
			(await offer_state(db, at_alive)).superseded_at,
			null,
			'the live scope stays pending: the grantor keeps its admin authority'
		);
	});

	test('a resolver that throws during the re-check aborts the revoke', async () => {
		const { test_app, recipient, live, state, db } = await setup();
		const grantor = await test_app.create_account({ username: 'scope_grantor_down' });
		await create_test_role_grant_direct(db, {
			actor_id: grantor.actor.id,
			role: ROLE_ADMIN,
			granted_by: null
		});
		const helper = await create_test_role_grant_direct(db, {
			actor_id: grantor.actor.id,
			role: GLOBAL_ROLE,
			granted_by: null
		});
		const scope_id = create_uuid();
		live.add(scope_id);
		const offer_id = await write_offer(
			db,
			grantor.actor.id,
			recipient,
			SCOPED_ROLE,
			'space',
			scope_id
		);
		state.fail = true;
		expect_logged_error(
			'unhandled action handler error: role_grant_revoke Error: scope resolver down'
		);
		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: role_grant_revoke_action_spec,
			params: { actor_id: grantor.actor.id, role_grant_id: helper.id },
			headers: test_app.create_session_headers()
		});
		assert.ok(!res.ok);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.internal_error);
		const grant_row = await db.query_one<{ revoked_at: string | null }>(
			`SELECT revoked_at FROM role_grant WHERE id = $1`,
			[helper.id]
		);
		assert.strictEqual(grant_row!.revoked_at, null, 'the revoke revoked nothing');
		assert.strictEqual((await offer_state(db, offer_id)).superseded_at, null);
	});
});
