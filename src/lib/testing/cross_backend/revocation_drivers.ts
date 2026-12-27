import '../assert_dev_env.ts';

/**
 * The credential revocations that the cross-process WS and SSE round-trip suites both close
 * a live connection on, in one table (`create_account_revocations`), so a revocation added
 * here is covered on both transports.
 *
 * Each row revokes a target account's credentials and asserts it succeeded. The suite opens
 * the target's connections first and asserts their close after, by the row's
 * `AccountRevocation.closes`. A revocation the suites drive on their own, such as an account
 * delete, stays in them.
 *
 * A consumer suite with a transport of its own can call the drivers directly.
 *
 * @module
 */

import { assert } from 'vitest';

import {
	account_session_find_action_spec,
	account_session_revoke_action_spec,
	AccountSessionFindOutput,
	AccountSessionRevokeOutput
} from '../../auth/account_action_specs.ts';
import {
	account_purge_action_spec,
	admin_token_revoke_all_action_spec
} from '../../auth/admin_action_specs.ts';
import { DEFAULT_TEST_PASSWORD } from '../test_credentials.ts';
import type { GatingCapability } from './capabilities.ts';
import { cross_rpc_call, expect_output } from './cross_rpc.ts';
import type { TestAccount } from '../test_app.ts';
import type { TestFixture } from './setup.ts';

/** POST a JSON body to a REST route on `account`'s session, asserting `200`. */
export const cross_post_as = async (
	fixture: TestFixture,
	account: TestAccount,
	path: string,
	body: unknown
): Promise<void> => {
	const res = await fixture.fresh_transport()(path, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...account.create_session_headers() },
		body: JSON.stringify(body)
	});
	assert.strictEqual(res.status, 200, `POST ${path}: ${await res.text()}`);
};

/**
 * Revoke the session `account`'s requests are sent on (`account_session_revoke`),
 * asserting it was revoked.
 */
export const cross_session_revoke_current = async (
	fixture: TestFixture,
	rpc_path: string,
	account: TestAccount
): Promise<void> => {
	const headers = account.create_session_headers();
	const { sessions } = expect_output(
		await cross_rpc_call(
			fixture.fresh_transport(),
			rpc_path,
			account_session_find_action_spec.method,
			undefined,
			headers
		),
		AccountSessionFindOutput
	);
	const current = sessions.filter((session) => session.is_current);
	assert.strictEqual(current.length, 1, `exactly one current session: ${JSON.stringify(sessions)}`);
	const output = expect_output(
		await cross_rpc_call(
			fixture.fresh_transport(),
			rpc_path,
			account_session_revoke_action_spec.method,
			{ session_id: current[0]!.id },
			headers
		),
		AccountSessionRevokeOutput
	);
	assert.strictEqual(output.revoked, true, 'account_session_revoke revoked the current session');
};

/**
 * Revoke every API token of `account_id` over the keeper's session
 * (`admin_token_revoke_all`), asserting success. The keeper must hold the admin role
 * and have one actor.
 */
export const cross_admin_token_revoke_all = async (
	fixture: TestFixture,
	rpc_path: string,
	account_id: string
): Promise<void> => {
	const res = await cross_rpc_call(
		fixture.transport,
		rpc_path,
		admin_token_revoke_all_action_spec.method,
		{ account_id },
		fixture.create_session_headers()
	);
	assert.ok(res.ok, `admin_token_revoke_all failed: ${JSON.stringify(res.error)}`);
};

/**
 * Purge `account_id` over the keeper's daemon token (`account_purge`), asserting success.
 * The keeper must have one actor.
 */
export const cross_account_purge = async (
	fixture: TestFixture,
	rpc_path: string,
	account_id: string
): Promise<void> => {
	const res = await cross_rpc_call(
		// an `Origin` line would discard the daemon token
		fixture.fresh_transport({ origin: null }),
		rpc_path,
		account_purge_action_spec.method,
		{ account_id, confirm: true },
		fixture.create_daemon_token_headers()
	);
	assert.ok(res.ok, `account_purge failed: ${JSON.stringify(res.error)}`);
};

/**
 * What a revocation row closes:
 *
 * - `account` — every connection of the target account, whatever credential
 *   opened it
 * - `session` — only the connections of the session the revocation was sent on
 *   (`TestAccount.create_session_headers`'s). The account's other sessions and its
 *   API tokens stay valid, and their connections open.
 */
export type AccountRevocationCloses = 'account' | 'session';

export interface AccountRevocation {
	/** Names the revocation in a case name and a failure message. */
	readonly label: string;
	/**
	 * Distinguishes the target account's username — unique in the table, and
	 * short enough that a suite's prefix keeps the username within `Username`.
	 */
	readonly slug: string;
	/**
	 * The capability flags the revocation needs beyond the suite's own transport flag,
	 * to pass to `requires` with it.
	 */
	readonly needs: ReadonlyArray<GatingCapability>;
	/** Which of the target's connections the revocation closes. */
	readonly closes: AccountRevocationCloses;
	/**
	 * Revoke `target`'s credentials and assert the revocation succeeded.
	 * `target` must have been created with `DEFAULT_TEST_PASSWORD`, which the
	 * password-change row presents.
	 */
	readonly revoke: (fixture: TestFixture, target: TestAccount) => Promise<void>;
}

export interface AccountRevocationsOptions {
	/** RPC endpoint path, for every row but `POST /logout` and `POST /password`. */
	readonly rpc_path: string;
	readonly logout_path: string;
	readonly password_path: string;
}

/**
 * The revocation rows both transport suites iterate: `admin_token_revoke_all`,
 * `POST /logout`, `account_session_revoke` of the caller's own session, `POST /password`,
 * and `account_purge`.
 */
export const create_account_revocations = (
	options: AccountRevocationsOptions
): ReadonlyArray<AccountRevocation> => {
	const { rpc_path, logout_path, password_path } = options;
	return [
		{
			label: 'admin_token_revoke_all',
			slug: 'token_revoke_all',
			needs: [],
			closes: 'account',
			revoke: (fixture, target) =>
				cross_admin_token_revoke_all(fixture, rpc_path, target.account.id)
		},
		{
			label: 'POST /logout',
			slug: 'logout',
			needs: [],
			closes: 'session',
			revoke: (fixture, target) => cross_post_as(fixture, target, logout_path, {})
		},
		{
			label: 'account_session_revoke',
			slug: 'session_revoke',
			needs: [],
			closes: 'session',
			revoke: (fixture, target) => cross_session_revoke_current(fixture, rpc_path, target)
		},
		{
			label: 'POST /password',
			slug: 'password',
			needs: [],
			closes: 'account',
			revoke: (fixture, target) =>
				cross_post_as(fixture, target, password_path, {
					current_password: DEFAULT_TEST_PASSWORD,
					new_password: 'revoked-new-password-456'
				})
		},
		{
			label: 'account_purge',
			slug: 'purge',
			needs: ['account_lifecycle'],
			closes: 'account',
			revoke: (fixture, target) => cross_account_purge(fixture, rpc_path, target.account.id)
		}
	];
};
