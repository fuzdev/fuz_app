/**
 * An offer carries its grantor's authority: the accept re-checks it before it
 * mints, and every grant revoke re-checks the revokee's outgoing offers,
 * superseding exactly the ones its remaining grants no longer authorize
 * (`create_offer_grantor_check`, over `reauthorize`, which defaults to
 * `authorize`).
 *
 * - **accept** — an offer whose grantor can't confer it now (never could, or
 *   its grant expired since) is refused 403 `role_grant_offer_not_authorized`,
 *   audited, and left pending; a mounting's `reauthorize` decides app roles,
 *   apart from `authorize`.
 * - **revoke** — a revoke of one grant leaves the offers another kept grant
 *   authorizes pending and supersedes the rest, audited `role_grant_revoked`
 *   with the revoked grant as `cause_id`.
 *
 * Twin of the Rust `fuz_auth` re-check cases.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';

import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import { has_scoped_role } from '#lib/auth/request_context.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { query_role_grant_offer_create } from '#lib/auth/role_grant_offer_queries.ts';
import type { RoleGrantOfferCreateAuthorize } from '#lib/auth/role_grant_offer_actions.ts';
import {
	ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED,
	role_grant_offer_accept_action_spec,
	role_grant_revoke_action_spec
} from '#lib/auth/role_grant_offer_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { create_test_role_grant_direct } from '#lib/testing/db_entities.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import type { Db } from '#lib/db/db.ts';
import { describe_db } from '../auth_db_default.ts';
import {
	RPC_PATH,
	TEST_APP_ROLE,
	create_app_role_route_specs,
	session_cookie_name
} from './role_grant_offer_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';

type TestAccount = Awaited<ReturnType<TestApp['create_account']>>;

/**
 * A scope-aware policy, the shape of a consumer's: a holder of `TEST_APP_ROLE`
 * at a scope may offer it at that scope.
 */
const scoped_holder_authorize: RoleGrantOfferCreateAuthorize = (auth, input) =>
	has_scoped_role(auth, ROLE_ADMIN, null) ||
	(input.scope_id !== null && has_scoped_role(auth, TEST_APP_ROLE, input.scope_id));

describe_db('role_grant_offer_actions.reauthorize', (get_db) => {
	const setup = async (
		options: {
			authorize?: RoleGrantOfferCreateAuthorize;
			reauthorize?: RoleGrantOfferCreateAuthorize;
		} = {}
	) => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: create_app_role_route_specs(options),
			db: get_db()
		});
		const grantor = await test_app.create_account({ username: 'reauth_grantor' });
		const recipient = await test_app.create_account({ username: 'reauth_recipient' });
		return { test_app, grantor, recipient, db: get_db() };
	};

	const grant = (db: Db, actor_id: Uuid, role: string, scope_id: Uuid | null = null) =>
		create_test_role_grant_direct(db, {
			actor_id,
			role,
			scope_kind: scope_id === null ? null : 'space',
			scope_id,
			granted_by: null
		});

	const offer = async (
		db: Db,
		grantor: TestAccount,
		recipient: TestAccount,
		scope_id: Uuid | null = null
	): Promise<Uuid> =>
		(
			await query_role_grant_offer_create(
				{ db },
				{
					from_actor_id: grantor.actor.id,
					to_account_id: recipient.account.id,
					role: TEST_APP_ROLE,
					scope_kind: scope_id === null ? null : 'space',
					scope_id,
					message: null,
					expires_at: new Date(Date.now() + 60 * 60 * 1000)
				}
			)
		).id;

	const accept = (test_app: TestApp, recipient: TestAccount, offer_id: Uuid) =>
		rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: role_grant_offer_accept_action_spec,
			params: { offer_id },
			headers: recipient.create_session_headers()
		});

	const revoke = (test_app: TestApp, actor_id: Uuid, role_grant_id: Uuid) =>
		rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: role_grant_revoke_action_spec,
			params: { actor_id, role_grant_id },
			headers: test_app.create_session_headers()
		});

	const offer_state = async (db: Db, offer_id: Uuid) =>
		(await db.query_one<{ accepted_at: string | null; superseded_at: string | null }>(
			`SELECT accepted_at, superseded_at FROM role_grant_offer WHERE id = $1`,
			[offer_id]
		))!;

	const assert_refused = async (
		db: Db,
		res: Awaited<ReturnType<typeof accept>>,
		offer_id: Uuid
	): Promise<void> => {
		assert.ok(!res.ok, JSON.stringify(res));
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.forbidden);
		assert.strictEqual(res.error.message, "the offer's grantor can no longer confer this role");
		assert.strictEqual(error_reason(res), ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED);
		const state = await offer_state(db, offer_id);
		assert.strictEqual(state.accepted_at, null, 'nothing minted');
		assert.strictEqual(state.superseded_at, null, 'the offer stays pending');
		const failures = await db.query<{ metadata: Record<string, unknown> }>(
			`SELECT metadata FROM audit_log
			 WHERE event_type = 'role_grant_offer_accept' AND outcome = 'failure'`
		);
		assert.deepEqual(
			failures.map((f) => f.metadata),
			[
				{
					offer_id,
					role: TEST_APP_ROLE,
					scope_id: (
						await db.query_one<{ scope_id: string | null }>(
							`SELECT scope_id FROM role_grant_offer WHERE id = $1`,
							[offer_id]
						)
					)!.scope_id,
					reason: ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED
				}
			]
		);
	};

	test('accept refuses an app-role offer its grantor could never confer', async () => {
		const { test_app, grantor, recipient, db } = await setup();
		const offer_id = await offer(db, grantor, recipient);
		await assert_refused(db, await accept(test_app, recipient, offer_id), offer_id);
	});

	test("accept refuses an offer whose grantor's authority expired since", async () => {
		const { test_app, grantor, recipient, db } = await setup();
		const admin = await grant(db, grantor.actor.id, ROLE_ADMIN);
		const offer_id = await offer(db, grantor, recipient);
		await db.query(`UPDATE role_grant SET expires_at = NOW() - interval '1 minute' WHERE id = $1`, [
			admin.id
		]);
		await assert_refused(db, await accept(test_app, recipient, offer_id), offer_id);
	});

	test('accept admits an offer the grantor still has the authority for', async () => {
		const { test_app, grantor, recipient, db } = await setup();
		await grant(db, grantor.actor.id, ROLE_ADMIN);
		const offer_id = await offer(db, grantor, recipient);
		const res = await accept(test_app, recipient, offer_id);
		assert.ok(res.ok, JSON.stringify(res));
	});

	test('reauthorize decides app roles apart from authorize', async () => {
		const space = create_uuid();
		// `authorize` stays admin-only; `reauthorize` admits the scoped holder
		const admitted = await setup({ reauthorize: scoped_holder_authorize });
		await grant(admitted.db, admitted.grantor.actor.id, TEST_APP_ROLE, space);
		const offer_id = await offer(admitted.db, admitted.grantor, admitted.recipient, space);
		const res = await accept(admitted.test_app, admitted.recipient, offer_id);
		assert.ok(res.ok, JSON.stringify(res));
	});

	test('a reauthorize that refuses wins over an authorize that admits', async () => {
		const { test_app, grantor, recipient, db } = await setup({
			authorize: () => true,
			reauthorize: () => false
		});
		await grant(db, grantor.actor.id, ROLE_ADMIN);
		const offer_id = await offer(db, grantor, recipient);
		await assert_refused(db, await accept(test_app, recipient, offer_id), offer_id);
	});

	test('a revoke supersedes only the outgoing offers the kept grants no longer authorize', async () => {
		const { test_app, grantor, recipient, db } = await setup({
			authorize: scoped_holder_authorize
		});
		const space_a = create_uuid();
		const space_b = create_uuid();
		const teacher_a = await grant(db, grantor.actor.id, TEST_APP_ROLE, space_a);
		await grant(db, grantor.actor.id, TEST_APP_ROLE, space_b);
		const offer_a = await offer(db, grantor, recipient, space_a);
		const offer_b = await offer(db, grantor, recipient, space_b);

		const res = await revoke(test_app, grantor.actor.id, teacher_a.id);
		assert.ok(res.ok, JSON.stringify(res));

		assert.ok((await offer_state(db, offer_a)).superseded_at, 'the revoked scope ends');
		assert.strictEqual(
			(await offer_state(db, offer_b)).superseded_at,
			null,
			'a kept grant still authorizes the other'
		);
		const rows = await db.query<{ metadata: Record<string, unknown> }>(
			`SELECT metadata FROM audit_log WHERE event_type = 'role_grant_offer_supersede'`
		);
		assert.deepEqual(
			rows.map((r) => r.metadata),
			[
				{
					offer_id: offer_a,
					role: TEST_APP_ROLE,
					scope_id: space_a,
					reason: 'role_grant_revoked',
					cause_id: teacher_a.id
				}
			]
		);
	});

	test("an admin's offers outlive the revoke of another grant, and end with the admin grant", async () => {
		const { test_app, grantor, recipient, db } = await setup();
		const admin = await grant(db, grantor.actor.id, ROLE_ADMIN);
		const teacher = await grant(db, grantor.actor.id, TEST_APP_ROLE, create_uuid());
		const offer_id = await offer(db, grantor, recipient);

		assert.ok((await revoke(test_app, grantor.actor.id, teacher.id)).ok);
		assert.strictEqual((await offer_state(db, offer_id)).superseded_at, null);

		assert.ok((await revoke(test_app, grantor.actor.id, admin.id)).ok);
		assert.ok((await offer_state(db, offer_id)).superseded_at);
	});
});
