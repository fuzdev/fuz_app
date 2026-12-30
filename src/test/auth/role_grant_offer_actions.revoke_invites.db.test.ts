/**
 * `role_grant_revoke` of a global `admin` grant deletes the unclaimed invites
 * the revokee's actor issued, each with an `invite_delete` audit row as the
 * revoker's, and answers how many. Whoever revokes it, the revokee included.
 * A claimed invite, another actor's, and a revoke of another role touch none.
 * Twin of the Rust `revoking_admin_deletes_the_actors_unclaimed_invites`
 * (`fuz_auth`).
 *
 * @module
 */

import { assert, test } from 'vitest';

import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import { create_test_extra_actor } from '#lib/testing/db_entities.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { role_grant_revoke_action_spec } from '#lib/auth/role_grant_offer_action_specs.ts';
import { create_role_grant_offer_actions } from '#lib/auth/role_grant_offer_actions.ts';
import { query_create_role_grant } from '#lib/auth/role_grant_queries.ts';
import { query_create_invite, query_invite_claim_unscoped } from '#lib/auth/invite_queries.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db } from '../auth_db_default.ts';
import {
	RPC_PATH,
	TEST_APP_ROLE,
	app_roles,
	offer_test_app_options
} from './role_grant_offer_test_helpers.ts';

describe_db('a revoked admin leaves no unclaimed invite', (get_db) => {
	const create_app = (): Promise<TestApp> =>
		create_test_app({
			...offer_test_app_options,
			db: get_db(),
			rpc_endpoints: (ctx) => [
				{
					path: RPC_PATH,
					actions: create_role_grant_offer_actions(ctx.deps, { roles: app_roles })
				}
			]
		});

	const invite = async (username: string, created_by: Uuid): Promise<Uuid> =>
		(await query_create_invite({ db: get_db() }, { username, created_by })).id;

	const invite_ids = async (): Promise<Array<Uuid>> =>
		(await get_db().query<{ id: Uuid }>(`SELECT id FROM invite ORDER BY id`)).map((r) => r.id);

	const invite_delete_rows = () =>
		get_db().query<{ actor_id: Uuid; account_id: Uuid; invite_id: Uuid }>(
			`SELECT actor_id, account_id, metadata->>'invite_id' AS invite_id
			 FROM audit_log WHERE event_type = 'invite_delete' ORDER BY metadata->>'invite_id'`
		);

	const revoke = async (
		test_app: TestApp,
		role_grant_id: Uuid,
		actor_id: Uuid,
		headers: Record<string, string>,
		acting?: Uuid
	) => {
		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: role_grant_revoke_action_spec,
			params: { actor_id, role_grant_id, acting },
			headers
		});
		assert.ok(res.ok, JSON.stringify(res));
		return res.result;
	};

	const admin_grant_of = async (actor_id: Uuid): Promise<Uuid> => {
		const row = await get_db().query_one<{ id: Uuid }>(
			`SELECT id FROM role_grant WHERE actor_id = $1 AND role = $2 AND revoked_at IS NULL`,
			[actor_id, ROLE_ADMIN]
		);
		assert.ok(row, 'an active admin grant');
		return row.id;
	};

	for (const revoker of ['another admin', 'the admin itself'] as const) {
		test(`revoked by ${revoker}: its unclaimed invites go, and nothing else`, async () => {
			const test_app = await create_app();
			const issuer = await test_app.create_account({
				username: 'demoted_issuer',
				roles: [ROLE_ADMIN]
			});
			// the account's other actor, an admin still
			const persona = await create_test_extra_actor(get_db(), issuer.account.id, 'persona');
			await query_create_role_grant(
				{ db: get_db() },
				{ actor_id: persona.id, role: ROLE_ADMIN, granted_by: null }
			);
			const unclaimed = [
				await invite('demoted_invitee_a', issuer.actor.id),
				await invite('demoted_invitee_b', issuer.actor.id)
			].sort();
			const claimed = await invite('demoted_invitee_claimed', issuer.actor.id);
			await query_invite_claim_unscoped({ db: get_db() }, claimed, test_app.backend.account.id);
			const kept = [
				claimed,
				await invite('demoted_invitee_persona', persona.id),
				await invite('demoted_invitee_keeper', test_app.backend.actor.id)
			].sort();

			const by_self = revoker === 'the admin itself';
			const result = await revoke(
				test_app,
				await admin_grant_of(issuer.actor.id),
				issuer.actor.id,
				by_self ? issuer.create_session_headers() : test_app.create_session_headers(),
				by_self ? issuer.actor.id : undefined
			);

			assert.deepStrictEqual(result, { ok: true, revoked: true, invites_deleted: 2 });
			assert.deepStrictEqual(await invite_ids(), kept);
			const caller = by_self ? issuer : test_app.backend;
			assert.deepStrictEqual(
				await invite_delete_rows(),
				unclaimed.map((invite_id) => ({
					actor_id: caller.actor.id,
					account_id: caller.account.id,
					invite_id
				}))
			);
		});
	}

	test("a revoke of another role leaves the actor's invites, and answers no count", async () => {
		const test_app = await create_app();
		const issuer = await test_app.create_account({
			username: 'teacher_issuer',
			roles: [ROLE_ADMIN]
		});
		const open = await invite('teacher_invitee', issuer.actor.id);
		const teacher = await query_create_role_grant(
			{ db: get_db() },
			{ actor_id: issuer.actor.id, role: TEST_APP_ROLE, granted_by: null }
		);

		const result = await revoke(
			test_app,
			teacher.id,
			issuer.actor.id,
			test_app.create_session_headers()
		);

		assert.deepStrictEqual(result, { ok: true, revoked: true });
		assert.deepStrictEqual(await invite_ids(), [open]);
	});
});
