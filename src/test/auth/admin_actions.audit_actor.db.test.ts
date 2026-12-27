/**
 * The audit rows of the admin mutations with no suite of their own for it name the
 * acting admin's actor: the two revoke-alls, the lockout clear and the undelete,
 * refused and accepted, and the settings update. The invite and account
 * removal rows have suites of their own.
 *
 * The self-service `account_session_revoke_all` writes the same event type as the
 * admin's with no actor, since it resolves none. The last test holds that apart.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	account_delete_action_spec,
	account_lockout_clear_action_spec,
	account_undelete_action_spec,
	admin_session_revoke_all_action_spec,
	admin_token_revoke_all_action_spec,
	app_settings_update_action_spec
} from '#lib/auth/admin_action_specs.ts';
import { create_account_actions } from '#lib/auth/account_actions.ts';
import { account_session_revoke_all_action_spec } from '#lib/auth/account_action_specs.ts';
import { create_admin_actions } from '#lib/auth/admin_actions.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import type { Db } from '#lib/db/db.ts';
import { create_test_app } from '#lib/testing/test_app.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { describe_db } from '../auth_db_default.ts';
import { RPC_PATH, admin_test_app_options } from './admin_rpc_test_helpers.ts';

const missing_account_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;

interface AuditIdentity {
	outcome: string;
	actor_id: string | null;
	account_id: string | null;
	target_account_id: string | null;
}

const read_rows = (db: Db, event_type: string): Promise<Array<AuditIdentity>> =>
	db.query<AuditIdentity>(
		`SELECT outcome, actor_id, account_id, target_account_id
		 FROM audit_log WHERE event_type = $1 ORDER BY seq`,
		[event_type]
	);

/** The verbs on an account id, with the event each writes. */
const ACCOUNT_VERBS: Array<{ spec: RequestResponseActionSpec; event_type: string }> = [
	{ spec: admin_session_revoke_all_action_spec, event_type: 'session_revoke_all' },
	{ spec: admin_token_revoke_all_action_spec, event_type: 'token_revoke_all' },
	{ spec: account_lockout_clear_action_spec, event_type: 'account_lockout_clear' },
	{ spec: account_undelete_action_spec, event_type: 'account_undelete' }
];

describe_db('admin_actions — the acting actor on the audit row', (get_db) => {
	describe('an account that does not exist', () => {
		test.each(ACCOUNT_VERBS)('$spec.method', async ({ spec, event_type }) => {
			const test_app = await create_test_app({ ...admin_test_app_options, db: get_db() });
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec,
				params: { account_id: missing_account_id },
				headers: test_app.create_session_headers()
			});
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 404);
			assert.deepStrictEqual(await read_rows(get_db(), event_type), [
				{
					outcome: 'failure',
					actor_id: test_app.backend.actor.id,
					account_id: test_app.backend.account.id,
					target_account_id: null
				}
			]);
		});
	});

	describe('another account', () => {
		// an accepted undelete needs an account deleted first, in the test below
		const verbs = ACCOUNT_VERBS.filter((v) => v.event_type !== 'account_undelete');
		test.each(verbs)('$spec.method', async ({ spec, event_type }) => {
			const test_app = await create_test_app({ ...admin_test_app_options, db: get_db() });
			const target = await test_app.create_account({ username: 'target' });
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec,
				params: { account_id: target.account.id },
				headers: test_app.create_session_headers()
			});
			assert.ok(res.ok, JSON.stringify(res));
			assert.deepStrictEqual(await read_rows(get_db(), event_type), [
				{
					outcome: 'success',
					actor_id: test_app.backend.actor.id,
					account_id: test_app.backend.account.id,
					target_account_id: target.account.id
				}
			]);
		});

		test('account_undelete, of an account deleted before it', async () => {
			const test_app = await create_test_app({ ...admin_test_app_options, db: get_db() });
			const target = await test_app.create_account({ username: 'target' });
			const params = { account_id: target.account.id };
			const headers = test_app.create_session_headers();
			for (const spec of [account_delete_action_spec, account_undelete_action_spec]) {
				const res = await rpc_call_for_spec({
					app: test_app.app,
					path: RPC_PATH,
					spec,
					params,
					headers
				});
				assert.ok(res.ok, JSON.stringify(res));
			}
			assert.deepStrictEqual(await read_rows(get_db(), 'account_undelete'), [
				{
					outcome: 'success',
					actor_id: test_app.backend.actor.id,
					account_id: test_app.backend.account.id,
					target_account_id: target.account.id
				}
			]);
		});
	});

	test('app_settings_update', async () => {
		const test_app = await create_test_app({ ...admin_test_app_options, db: get_db() });
		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: app_settings_update_action_spec,
			params: { open_signup: true },
			headers: test_app.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		assert.deepStrictEqual(await read_rows(get_db(), 'app_settings_update'), [
			{
				outcome: 'success',
				actor_id: test_app.backend.actor.id,
				account_id: test_app.backend.account.id,
				target_account_id: null
			}
		]);
	});

	test("an account's own session_revoke_all names no actor", async () => {
		const test_app = await create_test_app({
			...admin_test_app_options,
			db: get_db(),
			rpc_endpoints: (ctx) => [
				{
					path: RPC_PATH,
					actions: [
						...create_admin_actions(ctx.deps, {
							login_account_rate_limiter: ctx.login_account_rate_limiter
						}),
						...create_account_actions(ctx.deps)
					]
				}
			]
		});
		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: account_session_revoke_all_action_spec,
			params: undefined,
			headers: test_app.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		const [row, ...more] = await read_rows(get_db(), 'session_revoke_all');
		assert.strictEqual(more.length, 0);
		assert.ok(row);
		assert.strictEqual(row.actor_id, null);
		assert.strictEqual(row.account_id, test_app.backend.account.id);
	});
});
