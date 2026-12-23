/**
 * `admin_account_list`'s page size: an absent or `null` `limit` answers the
 * default page, never every account.
 *
 * @module
 */

import { test, assert } from 'vitest';

import {
	ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT,
	admin_account_list_action_spec
} from '#lib/auth/admin_action_specs.ts';
import { create_test_app } from '#lib/testing/test_app.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import { describe_db } from '../auth_db_default.ts';
import { RPC_PATH, admin_test_app_options } from './admin_rpc_test_helpers.ts';

describe_db('admin_actions_account_list', (get_db) => {
	for (const [name, params] of [
		['an absent', {}],
		['a null', { limit: null }]
	] as const) {
		test(`${name} limit answers the default page`, async () => {
			const db = get_db();
			const test_app = await create_test_app({ ...admin_test_app_options, db });
			// with the bootstrapped keeper, one account past the default page
			await db.query(
				`INSERT INTO account (username, password_hash)
				 SELECT 'listed_' || n, 'unused' FROM generate_series(1, $1::int) AS n`,
				[ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT]
			);

			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: admin_account_list_action_spec,
				params,
				headers: test_app.create_session_headers()
			});
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(res.result.accounts.length, ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT);
		});
	}
});
