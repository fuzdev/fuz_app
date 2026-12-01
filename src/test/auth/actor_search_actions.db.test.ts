/**
 * Integration tests for the `actor_search` RPC action.
 *
 * Adversarial input + auth gates are covered by the generic suites in
 * ./actor_search_actions.rpc_suites.db.test.ts. This file pins the
 * handler-specific contracts: admin-only on empty `scope_ids`,
 * scope-filtered visibility for non-admin callers, `display_name`
 * omitted-not-null, and the regression guard on the per-call cap.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { Uuid, create_uuid } from '#lib/primitive_schemas.ts';

import { create_test_app } from '#lib/testing/test_app.ts';
import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import { create_actor_search_actions } from '#lib/auth/actor_search_actions.ts';
import {
	ACTOR_SEARCH_LIMIT_DEFAULT,
	ACTOR_SEARCH_LIMIT_MAX,
	ACTOR_SEARCH_SCOPE_IDS_MAX,
	ERROR_ACTOR_SEARCH_SCOPE_REQUIRED,
	actor_search_action_spec
} from '#lib/auth/actor_search_action_specs.ts';
import { query_create_role_grant } from '#lib/auth/role_grant_queries.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { Db } from '#lib/db/db.ts';
import type { RouteSpec } from '#lib/http/route_spec.ts';

import { describe_db } from '../auth_db_default.ts';

const session_cookie_name = 'test_actor_search';
const RPC_PATH = '/api/rpc';

const create_route_specs = (ctx: AppServerContext): Array<RouteSpec> => [
	...create_rpc_endpoint({
		notification_sender: ctx.deps.notification_sender,
		action_ip_rate_limiter: null,
		action_account_rate_limiter: null,
		path: RPC_PATH,
		actions: create_actor_search_actions({ log: ctx.deps.log }),
		log: ctx.deps.log
	})
];

const grant_student = async (db: Db, actor_id: Uuid, scope_id: Uuid): Promise<void> => {
	await query_create_role_grant(
		{ db },
		{ actor_id, role: 'classroom_student', scope_kind: 'classroom', scope_id, granted_by: null }
	);
};

describe_db('actor_search_actions', (get_db) => {
	test('ACTOR_SEARCH_LIMIT_MAX regression guard — bumping requires re-deriving the enumeration threat model', () => {
		assert.strictEqual(ACTOR_SEARCH_LIMIT_MAX, 50);
	});

	test('non-admin caller with scope_ids gets actors in those scopes', async () => {
		const db = get_db();
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		const caller = await test_app.create_account({ username: 'teacher' });
		const scope = create_uuid();
		// Any active grant on the scope lets its holder search it.
		await grant_student(db, caller.actor.id, scope);
		const alpha = await test_app.create_account({ username: 'alpha' });
		await db.query(`UPDATE actor SET name = $1 WHERE id = $2`, ['Alpha', alpha.actor.id]);
		await query_create_role_grant(
			{ db },
			{
				actor_id: alpha.actor.id,
				role: 'classroom_student',
				scope_kind: 'classroom',
				scope_id: scope,
				granted_by: null
			}
		);
		const outside = await test_app.create_account({ username: 'alpha_outside' });
		await db.query(`UPDATE actor SET name = $1 WHERE id = $2`, ['Alpha-Out', outside.actor.id]);

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'alp', scope_ids: [scope] },
			headers: caller.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		const ids = res.result.actors.map((a) => a.id);
		assert.deepStrictEqual(ids, [alpha.actor.id]);
	});

	test('a populated scope the caller holds nothing on answers no rows, for an admin its members', async () => {
		const db = get_db();
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		const caller = await test_app.create_account({ username: 'outsider' });
		const admin = await test_app.create_account({ username: 'admin_in', roles: [ROLE_ADMIN] });
		const member = await test_app.create_account({ username: 'member' });
		const scope = create_uuid();
		await grant_student(db, member.actor.id, scope);

		const search = async (headers: Record<string, string>): Promise<Array<Uuid>> => {
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: actor_search_action_spec,
				params: { query: 'member', scope_ids: [scope] },
				headers
			});
			assert.ok(res.ok, JSON.stringify(res));
			return res.result.actors.map((a) => a.id);
		};
		assert.deepStrictEqual(await search(caller.create_session_headers()), []);
		assert.deepStrictEqual(await search(admin.create_session_headers()), [member.actor.id]);
	});

	test('scope_ids is capped at ACTOR_SEARCH_SCOPE_IDS_MAX', async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs,
			db: get_db()
		});
		const caller = await test_app.create_account({ username: 'caller_cap' });
		const search = (n: number) =>
			rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: actor_search_action_spec,
				params: { query: 'a', scope_ids: Array.from({ length: n }, () => create_uuid()) },
				headers: caller.create_session_headers()
			});
		assert.ok((await search(ACTOR_SEARCH_SCOPE_IDS_MAX)).ok);
		const over = await search(ACTOR_SEARCH_SCOPE_IDS_MAX + 1);
		assert.ok(!over.ok);
		assert.strictEqual(over.error.code, JSONRPC_ERROR_CODES.invalid_params);
	});

	test('non-admin caller with empty scope_ids is rejected with actor_search_scope_required', async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs,
			db: get_db()
		});
		const caller = await test_app.create_account({ username: 'student' });

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'a' },
			headers: caller.create_session_headers()
		});
		assert.ok(!res.ok);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
		const data = res.error.data as { reason?: string } | undefined;
		assert.strictEqual(data?.reason, ERROR_ACTOR_SEARCH_SCOPE_REQUIRED);
	});

	test('non-admin caller with scope_ids: [] is rejected — empty array is equivalent to omitted', async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs,
			db: get_db()
		});
		const caller = await test_app.create_account({ username: 'student2' });

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'a', scope_ids: [] },
			headers: caller.create_session_headers()
		});
		assert.ok(!res.ok);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
		const data = res.error.data as { reason?: string } | undefined;
		assert.strictEqual(data?.reason, ERROR_ACTOR_SEARCH_SCOPE_REQUIRED);
	});

	test('admin caller may omit scope_ids for unbounded global search', async () => {
		const db = get_db();
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		const admin = await test_app.create_account({ username: 'admin_user', roles: [ROLE_ADMIN] });
		const alpha = await test_app.create_account({ username: 'alpha_target' });
		await db.query(`UPDATE actor SET name = $1 WHERE id = $2`, ['Alpha Target', alpha.actor.id]);

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'alp' },
			headers: admin.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		const ids = res.result.actors.map((a) => a.id);
		assert.isTrue(ids.includes(alpha.actor.id));
	});

	test('admin status is account-grain — admin role on any actor on the account unlocks the global arm', async () => {
		const db = get_db();
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		// Create the admin with no role first, then grant admin on a separate actor on the same account.
		const admin = await test_app.create_account({ username: 'admin_alt' });
		// Create a second actor on this account.
		const second_actor = await db.query_one<{ id: Uuid }>(
			`INSERT INTO actor (account_id, name) VALUES ($1, 'second') RETURNING id`,
			[admin.account.id]
		);
		assert.ok(second_actor);
		await query_create_role_grant(
			{ db },
			{ actor_id: second_actor.id, role: ROLE_ADMIN, granted_by: null }
		);
		// Even though the caller's primary actor has no admin role_grant, the account does.
		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'a' },
			headers: admin.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
	});

	test('a soft-deleted granting actor does not unlock the global arm', async () => {
		// The tombstone half of the account-grain case above, and its mutation
		// check: identical setup, plus a soft-delete on the actor holding the
		// grant. Soft-delete leaves the `role_grant` row intact (undelete
		// restores it), so the tombstone-blind account-role query still reports
		// admin here — the handler reads the active-only one instead.
		//
		// The caller's own primary actor stays live, so the session still
		// resolves and the only thing that can refuse the call is the admin gate.
		const db = get_db();
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs,
			db,
			exclude_db_invariants: {
				actor_tombstone_disagrees_with_account:
					'one actor of a live account is soft-deleted by hand — a state no handler produces yet'
			}
		});
		const admin = await test_app.create_account({ username: 'admin_tombstoned' });
		const second_actor = await db.query_one<{ id: Uuid }>(
			`INSERT INTO actor (account_id, name) VALUES ($1, 'second') RETURNING id`,
			[admin.account.id]
		);
		assert.ok(second_actor);
		await query_create_role_grant(
			{ db },
			{ actor_id: second_actor.id, role: ROLE_ADMIN, granted_by: null }
		);
		await db.query(`UPDATE actor SET deleted_at = NOW() WHERE id = $1`, [second_actor.id]);

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'a' },
			headers: admin.create_session_headers()
		});
		assert.ok(!res.ok, JSON.stringify(res));
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
		const data = res.error.data as { reason?: string } | undefined;
		assert.strictEqual(data?.reason, ERROR_ACTOR_SEARCH_SCOPE_REQUIRED);
	});

	test('display_name is omitted (not null) when actor.name trims to empty', async () => {
		const db = get_db();
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		const admin = await test_app.create_account({ username: 'admin2', roles: [ROLE_ADMIN] });
		const target = await test_app.create_account({ username: 'target' });
		// Whitespace-only name — handler's .trim() collapses to falsy. Use two spaces
		// so a single-space query prefix matches.
		await db.query(`UPDATE actor SET name = '  ' WHERE id = $1`, [target.actor.id]);

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: ' ' },
			headers: admin.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		const entry = res.result.actors.find((a) => a.id === target.actor.id);
		assert.ok(entry, 'target not in result');
		// The wire contract: `display_name` is `undefined`, not `null`, not a blank
		// string. JSON serialization drops the field entirely.
		assert.strictEqual(entry.display_name, undefined);
		assert.ok(!('display_name' in entry), 'display_name key leaked into response');
	});

	test('search row exposes only id/username/display_name — no control-plane fields', async () => {
		const db = get_db();
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		const admin = await test_app.create_account({ username: 'admin_fields', roles: [ROLE_ADMIN] });
		const target = await test_app.create_account({ username: 'searchtarget' });
		// Populate the control-plane fields on the underlying rows so the test
		// proves the WIRE PROJECTION drops them — not that they happened to be
		// null. The search row omits `account_id` / `email` / timestamps / role
		// state for the same reasons `actor_lookup` does (security.md
		// §Authorization "Actor-search scope gate").
		await db.query(`UPDATE account SET email = $1 WHERE id = $2`, [
			'searchtarget@example.com',
			target.account.id
		]);

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'searchtarget' },
			headers: admin.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		const entry = res.result.actors.find((a) => a.id === target.actor.id);
		assert.ok(entry, 'target not in result');

		const allowed = new Set(['id', 'username', 'display_name']);
		for (const key of Object.keys(entry)) {
			assert.ok(
				allowed.has(key),
				`unexpected key '${
					key
				}' in actor_search row — only id/username/display_name are wire-exposed`
			);
		}
		for (const forbidden of [
			'account_id',
			'email',
			'email_verified',
			'created_at',
			'updated_at',
			'deleted_at',
			'role',
			'role_grants',
			'password_hash'
		]) {
			assert.ok(!(forbidden in entry), `${forbidden} leaked into the actor_search wire row`);
		}
	});

	test('rejects query: "" at the schema (min(1))', async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs,
			db: get_db()
		});
		const caller = await test_app.create_account({ username: 'caller2', roles: [ROLE_ADMIN] });

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: '' },
			headers: caller.create_session_headers()
		});
		assert.ok(!res.ok);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
	});

	test('omitted limit falls back to ACTOR_SEARCH_LIMIT_DEFAULT', async () => {
		const db = get_db();
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		const admin = await test_app.create_account({ username: 'lim_admin', roles: [ROLE_ADMIN] });
		// Create > ACTOR_SEARCH_LIMIT_DEFAULT actors matching a unique prefix so the
		// admin caller's own username doesn't pollute the result count.
		for (let i = 0; i < ACTOR_SEARCH_LIMIT_DEFAULT + 5; i++) {
			const acct = await test_app.create_account({ username: `xprefixuser_${i}` });
			await db.query(`UPDATE actor SET name = $1 WHERE id = $2`, [
				`Xprefix Target ${i}`,
				acct.actor.id
			]);
		}
		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'xprefix' },
			headers: admin.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		assert.strictEqual(res.result.actors.length, ACTOR_SEARCH_LIMIT_DEFAULT);
	});

	test('caller appears in own search results when they hold a grant on the scope', async () => {
		const db = get_db();
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		const teacher = await test_app.create_account({ username: 'self_teacher' });
		await db.query(`UPDATE actor SET name = $1 WHERE id = $2`, ['Self Teacher', teacher.actor.id]);
		const scope = create_uuid();
		await query_create_role_grant(
			{ db },
			{
				actor_id: teacher.actor.id,
				role: 'classroom_teacher',
				scope_kind: 'classroom',
				scope_id: scope,
				granted_by: null
			}
		);

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'self', scope_ids: [scope] },
			headers: teacher.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		const ids = res.result.actors.map((a) => a.id);
		assert.isTrue(ids.includes(teacher.actor.id), 'caller not in own search results');
	});

	test('rejects limit past ACTOR_SEARCH_LIMIT_MAX', async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs,
			db: get_db()
		});
		const caller = await test_app.create_account({ username: 'caller3', roles: [ROLE_ADMIN] });

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'a', limit: ACTOR_SEARCH_LIMIT_MAX + 1 },
			headers: caller.create_session_headers()
		});
		assert.ok(!res.ok);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
	});

	test('empty result on no-match — no error', async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs,
			db: get_db()
		});
		const caller = await test_app.create_account({ username: 'caller4', roles: [ROLE_ADMIN] });

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: actor_search_action_spec,
			params: { query: 'no_such_prefix_zzz' },
			headers: caller.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		// caller4 exists with name 'caller4' so verify only our explicit non-match
		const matches = res.result.actors.filter((a) => a.username.startsWith('no_such'));
		assert.deepStrictEqual(matches, []);
	});
});
