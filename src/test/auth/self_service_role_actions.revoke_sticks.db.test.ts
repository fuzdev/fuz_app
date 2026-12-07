/**
 * `self_service_role_set` — an admin's revoke sticks.
 *
 * Enabling a role refuses 403 `role_self_service_revoked` while an admin's
 * revoke of the account's global grant stands: no admin has granted the role
 * since (`query_account_global_role_revoke_stands`). An expiry, the account's
 * own disable, and a scoped grant's revoke never stick; an admin's assign or
 * an accepted admin offer clears it. Twin of the Rust `fuz_auth`
 * `tests/self_service_role.rs`.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';

import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import { create_role_registry } from '#lib/auth/role_schema.ts';
import { create_self_service_role_actions } from '#lib/auth/self_service_role_actions.ts';
import { create_standard_rpc_actions } from '#lib/auth/standard_rpc_actions.ts';
import {
	ERROR_ROLE_SELF_SERVICE_REVOKED,
	self_service_role_set_action_spec
} from '#lib/auth/self_service_role_action_specs.ts';
import { query_create_role_grant } from '#lib/auth/role_grant_queries.ts';
import { query_create_actor } from '#lib/auth/account_queries.ts';
import { query_revoke_role_grant } from '#lib/auth/role_grant_offer_queries.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { rpc_call, rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { RouteSpec } from '#lib/http/route_spec.ts';

import { describe_db } from '../auth_db_default.ts';
import { offer_grantor_check_refuse_all } from './offer_grantor_check_helpers.ts';

const session_cookie_name = '__Host-test_session';
const RPC_PATH = '/api/rpc';

/** The role under test: admin-grantable and self-service. */
const ROLE = 'volunteer';

const roles = create_role_registry([{ name: ROLE, grant_paths: ['admin', 'self_service'] }]);

const create_route_specs = (ctx: AppServerContext): Array<RouteSpec> =>
	create_rpc_endpoint({
		record_role_snapshot_refusal: null,
		notification_sender: ctx.deps.notification_sender,
		action_ip_rate_limiter: null,
		action_account_rate_limiter: null,
		action_mutation_rate_limiter: null,
		action_method_rate_limiters: new Map(),
		path: RPC_PATH,
		actions: [
			...create_standard_rpc_actions(ctx.deps, { login_account_rate_limiter: null, roles }),
			...create_self_service_role_actions(ctx.deps, { roles })
		],
		log: ctx.deps.log
	});

describe_db('self_service_role_set — admin revoke sticks', (get_db) => {
	const setup = async (username: string) => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs,
			db: get_db()
		});
		const caller = await test_app.create_account({ username });
		const admin_headers = test_app.create_session_headers();
		const caller_headers = caller.create_session_headers();
		return { test_app, caller, admin_headers, caller_headers };
	};

	const call = (
		test_app: TestApp,
		headers: Record<string, string>,
		method: string,
		params: Record<string, unknown>
	) => rpc_call({ app: test_app.app, path: RPC_PATH, method, params, headers });

	const toggle = (
		test_app: TestApp,
		headers: Record<string, string>,
		enabled: boolean,
		acting?: Uuid
	) =>
		rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: self_service_role_set_action_spec,
			params: { role: ROLE, enabled, ...(acting ? { acting } : {}) },
			headers
		});

	const active_grant_id = async (actor_id: string): Promise<Uuid | null> => {
		const row = await get_db().query_one<{ id: Uuid }>(
			`SELECT id FROM role_grant
			 WHERE actor_id = $1 AND role = $2 AND scope_id IS NULL AND revoked_at IS NULL`,
			[actor_id, ROLE]
		);
		return row?.id ?? null;
	};

	/** Grant through the toggle, then revoke through the admin verb. */
	const admin_revokes_self_grant = async (
		ctx: Awaited<ReturnType<typeof setup>>,
		actor_id = ctx.caller.actor.id,
		acting?: Uuid
	): Promise<void> => {
		const enabled = await toggle(ctx.test_app, ctx.caller_headers, true, acting);
		assert.ok(enabled.ok, JSON.stringify(enabled));
		const grant_id = await active_grant_id(actor_id);
		assert.ok(grant_id);
		const revoked = await call(ctx.test_app, ctx.admin_headers, 'role_grant_revoke', {
			actor_id,
			role_grant_id: grant_id
		});
		assert.ok(revoked.ok, JSON.stringify(revoked));
	};

	const assert_refused = async (
		res: Awaited<ReturnType<typeof toggle>>,
		account_id: string
	): Promise<void> => {
		assert.ok(!res.ok, JSON.stringify(res));
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.forbidden);
		assert.strictEqual(res.error.message, 'role was revoked by an admin');
		assert.deepEqual(res.error.data, { reason: ERROR_ROLE_SELF_SERVICE_REVOKED });
		const failures = await get_db().query<{ metadata: Record<string, unknown> }>(
			`SELECT metadata FROM audit_log
			 WHERE event_type = 'role_grant_create' AND outcome = 'failure' AND account_id = $1`,
			[account_id]
		);
		assert.strictEqual(failures.length, 1);
		assert.deepEqual(failures[0]!.metadata, {
			role: ROLE,
			scope_kind: null,
			scope_id: null,
			self_service: true,
			reason: ERROR_ROLE_SELF_SERVICE_REVOKED
		});
	};

	test('a self disable then enable re-grants', async () => {
		const ctx = await setup('sticks_self_cycle');
		assert.ok((await toggle(ctx.test_app, ctx.caller_headers, true)).ok);
		assert.ok((await toggle(ctx.test_app, ctx.caller_headers, false)).ok);
		const res = await toggle(ctx.test_app, ctx.caller_headers, true);
		assert.ok(res.ok, JSON.stringify(res));
		assert.strictEqual(res.result.changed, true);
	});

	test("an admin's revoke refuses the enable, audited, with no grant written", async () => {
		const ctx = await setup('sticks_admin_revoke');
		await admin_revokes_self_grant(ctx);
		const successes_before = await get_db().query(
			`SELECT 1 FROM audit_log
			 WHERE event_type = 'role_grant_create' AND outcome = 'success' AND account_id = $1`,
			[ctx.caller.account.id]
		);
		const res = await toggle(ctx.test_app, ctx.caller_headers, true);
		await assert_refused(res, ctx.caller.account.id);
		assert.strictEqual(await active_grant_id(ctx.caller.actor.id), null);
		const successes_after = await get_db().query(
			`SELECT 1 FROM audit_log
			 WHERE event_type = 'role_grant_create' AND outcome = 'success' AND account_id = $1`,
			[ctx.caller.account.id]
		);
		assert.strictEqual(successes_after.length, successes_before.length);
	});

	test("an admin's assign clears it, and a self disable after doesn't stick", async () => {
		const ctx = await setup('sticks_assign_clears');
		await admin_revokes_self_grant(ctx);
		const assigned = await call(ctx.test_app, ctx.admin_headers, 'role_grant_assign', {
			to_account_id: ctx.caller.account.id,
			role: ROLE
		});
		assert.ok(assigned.ok, JSON.stringify(assigned));
		assert.ok((await toggle(ctx.test_app, ctx.caller_headers, false)).ok);
		const res = await toggle(ctx.test_app, ctx.caller_headers, true);
		assert.ok(res.ok, JSON.stringify(res));
		assert.strictEqual(res.result.changed, true);
	});

	test("an accepted admin offer clears it, and a self disable after doesn't stick", async () => {
		const ctx = await setup('sticks_offer_clears');
		await admin_revokes_self_grant(ctx);
		const offered = await call(ctx.test_app, ctx.admin_headers, 'role_grant_offer_create', {
			to_account_id: ctx.caller.account.id,
			role: ROLE
		});
		assert.ok(offered.ok, JSON.stringify(offered));
		const offer_id = (offered.result as { offer: { id: string } }).offer.id;
		const accepted = await call(ctx.test_app, ctx.caller_headers, 'role_grant_offer_accept', {
			offer_id
		});
		assert.ok(accepted.ok, JSON.stringify(accepted));
		assert.ok((await toggle(ctx.test_app, ctx.caller_headers, false)).ok);
		const res = await toggle(ctx.test_app, ctx.caller_headers, true);
		assert.ok(res.ok, JSON.stringify(res));
		assert.strictEqual(res.result.changed, true);
	});

	test("an admin's revoke of one actor's grant refuses the account's other actor", async () => {
		const ctx = await setup('sticks_two_actors');
		const second = await query_create_actor({ db: get_db() }, ctx.caller.account.id, 'second');
		await admin_revokes_self_grant(ctx, ctx.caller.actor.id, ctx.caller.actor.id);
		const res = await toggle(ctx.test_app, ctx.caller_headers, true, second.id);
		await assert_refused(res, ctx.caller.account.id);
		assert.strictEqual(await active_grant_id(second.id), null);
	});

	test("an expiry doesn't stick", async () => {
		const ctx = await setup('sticks_expiry');
		assert.ok((await toggle(ctx.test_app, ctx.caller_headers, true)).ok);
		await get_db().query(
			`UPDATE role_grant SET revoked_at = NOW(), revoked_by = NULL, revoked_reason = 'expired'
			 WHERE actor_id = $1 AND role = $2`,
			[ctx.caller.actor.id, ROLE]
		);
		const res = await toggle(ctx.test_app, ctx.caller_headers, true);
		assert.ok(res.ok, JSON.stringify(res));
		assert.strictEqual(res.result.changed, true);
	});

	test('a held grant with an older admin revoke answers the no-op', async () => {
		const ctx = await setup('sticks_held');
		await admin_revokes_self_grant(ctx);
		const assigned = await call(ctx.test_app, ctx.admin_headers, 'role_grant_assign', {
			to_account_id: ctx.caller.account.id,
			role: ROLE
		});
		assert.ok(assigned.ok, JSON.stringify(assigned));
		const res = await toggle(ctx.test_app, ctx.caller_headers, true);
		assert.ok(res.ok, JSON.stringify(res));
		assert.strictEqual(res.result.changed, false);
	});

	test('a revoke whose revoker is gone (purged) still sticks', async () => {
		const ctx = await setup('sticks_purged_revoker');
		assert.ok((await toggle(ctx.test_app, ctx.caller_headers, true)).ok);
		const grant_id = await active_grant_id(ctx.caller.actor.id);
		assert.ok(grant_id);
		// a dangling `revoked_by` — the stamp a purged admin's revoke leaves
		const revoked = await query_revoke_role_grant(
			{ db: get_db() },
			offer_grantor_check_refuse_all,
			grant_id,
			ctx.caller.actor.id,
			create_uuid()
		);
		assert.ok(revoked);
		const res = await toggle(ctx.test_app, ctx.caller_headers, true);
		await assert_refused(res, ctx.caller.account.id);
	});

	test("a scoped grant's admin revoke doesn't stick", async () => {
		const ctx = await setup('sticks_scoped');
		const scoped = await query_create_role_grant(
			{ db: get_db() },
			{
				actor_id: ctx.caller.actor.id,
				role: ROLE,
				scope_kind: 'classroom',
				scope_id: create_uuid(),
				granted_by: null
			}
		);
		const revoked = await call(ctx.test_app, ctx.admin_headers, 'role_grant_revoke', {
			actor_id: ctx.caller.actor.id,
			role_grant_id: scoped.id
		});
		assert.ok(revoked.ok, JSON.stringify(revoked));
		const res = await toggle(ctx.test_app, ctx.caller_headers, true);
		assert.ok(res.ok, JSON.stringify(res));
		assert.strictEqual(res.result.changed, true);
	});
});
