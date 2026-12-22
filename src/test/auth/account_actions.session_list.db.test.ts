/**
 * `account_session_list` marks the caller's own session `is_current` — the
 * session its credential hashes to — and none for a bearer caller, which no
 * session authenticated.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { create_account_actions } from '#lib/auth/account_actions.ts';
import { account_session_list_action_spec } from '#lib/auth/account_action_specs.ts';
import { create_test_app, type CreateTestAppOptions } from '#lib/testing/test_app.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';

import { describe_db } from '../auth_db_default.ts';

const session_cookie_name = '__Host-test_session';
const RPC_PATH = '/api/rpc';

const test_app_options: CreateTestAppOptions = {
	session_cookie_name,
	create_route_specs: () => [],
	rpc_endpoints: (ctx) => [{ path: RPC_PATH, actions: create_account_actions(ctx.deps) }]
};

describe_db('account_actions.session_list', (get_db) => {
	describe('account_session_list is_current', () => {
		test("a session caller's list marks its own session, and only it", async () => {
			const test_app = await create_test_app({ ...test_app_options, db: get_db() });
			const account = await test_app.create_account({ username: 'session_list_current' });

			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_list_action_spec,
				params: undefined,
				headers: account.create_session_headers()
			});
			assert.ok(res.ok, JSON.stringify(res));
			const current = res.result.sessions.filter((s) => s.is_current);
			assert.strictEqual(current.length, 1);
			assert.strictEqual(current[0]!.account_id, account.account.id);
		});

		test("a bearer caller's list marks no session current", async () => {
			const test_app = await create_test_app({ ...test_app_options, db: get_db() });
			const account = await test_app.create_account({ username: 'session_list_bearer' });

			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_list_action_spec,
				params: undefined,
				headers: account.create_bearer_headers(),
				suppress_default_origin: true
			});
			assert.ok(res.ok, JSON.stringify(res));
			assert.ok(res.result.sessions.length > 0, 'the account has a session to list');
			assert.isFalse(res.result.sessions.some((s) => s.is_current));
		});
	});
});
