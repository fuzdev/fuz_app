/**
 * `account_lockout_clear` — clears an account's login and password-change
 * failure buckets after its audit row commits, and nothing else; a missing
 * target is a 404 with a failure row, as the revoke-alls answer.
 *
 * @module
 */

import { test, assert } from 'vitest';

import {
	account_lockout_clear_action_spec,
	audit_log_list_action_spec
} from '#lib/auth/admin_action_specs.ts';
import {
	login_account_rate_key,
	login_name_rate_key,
	password_change_rate_key
} from '#lib/auth/account_rate_keys.ts';
import { RateLimiter } from '#lib/rate_limiter.ts';
import { create_test_app } from '#lib/testing/test_app.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { describe_db } from '../auth_db_default.ts';
import {
	RPC_PATH,
	create_admin_route_specs,
	session_cookie_name
} from './admin_rpc_test_helpers.ts';

const MAX_ATTEMPTS = 3;

const missing_account_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;

const create_limiter = (): RateLimiter =>
	new RateLimiter({ max_attempts: MAX_ATTEMPTS, window_ms: 60_000, cleanup_interval_ms: 0 });

const spend = (limiter: RateLimiter, key: string): void => {
	for (let i = 0; i < MAX_ATTEMPTS; i++) limiter.record(key);
};

describe_db('admin_actions_lockout_clear', (get_db) => {
	test("clears the target's login and password-change buckets and nothing else", async () => {
		const limiter = create_limiter();
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: create_admin_route_specs,
			db: get_db(),
			app_options: { login_account_rate_limiter: limiter }
		});
		const target = await test_app.create_account({ username: 'locked_out' });
		const other = await test_app.create_account({ username: 'still_locked' });
		const target_id = target.account.id;
		const spent = [
			login_account_rate_key(target_id),
			password_change_rate_key(target_id),
			login_name_rate_key(target_id),
			login_account_rate_key(other.account.id)
		];
		for (const key of spent) spend(limiter, key);

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: account_lockout_clear_action_spec,
			params: { account_id: target_id },
			headers: test_app.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		assert.deepStrictEqual(res.result, { ok: true });

		assert.strictEqual(limiter.check(login_account_rate_key(target_id)).remaining, MAX_ATTEMPTS);
		assert.strictEqual(limiter.check(password_change_rate_key(target_id)).remaining, MAX_ATTEMPTS);
		assert.strictEqual(
			limiter.check(login_name_rate_key(target_id)).remaining,
			0,
			'a missed login identifier is not the account'
		);
		assert.strictEqual(
			limiter.check(login_account_rate_key(other.account.id)).remaining,
			0,
			'another account stays locked'
		);

		const audit_res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: audit_log_list_action_spec,
			params: { event_type: 'account_lockout_clear' },
			headers: test_app.create_session_headers()
		});
		assert.ok(audit_res.ok);
		const [row] = audit_res.result.events;
		assert.ok(row);
		assert.strictEqual(row.outcome, 'success');
		assert.strictEqual(row.target_account_id, target_id);

		limiter.dispose();
	});

	test('a missing target answers 404, writes a failure row, and clears nothing', async () => {
		const limiter = create_limiter();
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: create_admin_route_specs,
			db: get_db(),
			app_options: { login_account_rate_limiter: limiter }
		});
		spend(limiter, login_account_rate_key(missing_account_id));

		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: account_lockout_clear_action_spec,
			params: { account_id: missing_account_id },
			headers: test_app.create_session_headers()
		});
		assert.ok(!res.ok);
		assert.strictEqual(res.status, 404);
		assert.strictEqual((res.error.data as { reason: string }).reason, 'account_not_found');
		assert.strictEqual(limiter.check(login_account_rate_key(missing_account_id)).remaining, 0);

		const audit_res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: audit_log_list_action_spec,
			params: { event_type: 'account_lockout_clear' },
			headers: test_app.create_session_headers()
		});
		assert.ok(audit_res.ok);
		const [row] = audit_res.result.events;
		assert.ok(row);
		assert.strictEqual(row.outcome, 'failure');
		assert.strictEqual(row.target_account_id, null);
		const metadata = row.metadata as { reason?: string; attempted_account_id?: string };
		assert.strictEqual(metadata.reason, 'account_not_found');
		assert.strictEqual(metadata.attempted_account_id, missing_account_id);

		limiter.dispose();
	});
});
