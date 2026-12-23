import '../assert_dev_env.ts';

/**
 * Cross-process **credential deadline** suite: a long-lived connection
 * closes when the credential it was opened with expires.
 *
 * The credential of a WebSocket or an audit stream is checked as it opens and not
 * again, and a revocation closes the connection by identity. Expiry writes nothing
 * a revocation listener could hear, so each spine carries the credential's deadline
 * on the connection (`ResolvedAuth.credential_deadline`) and closes it there: a
 * socket with `WS_CLOSE_SESSION_REVOKED` and
 * `WS_CLOSE_CREDENTIAL_EXPIRED_REASON`, a stream by ending it.
 *
 * Each case pulls a fresh account's credential expiries in to
 * `EXPIRY_SECONDS` from now with the daemon-token
 * `_testing_shorten_credential_expiry` seam, **before** opening the
 * connection (the deadline is read when the credential resolves), then checks
 * the connection is open short of the deadline and closed at it:
 *
 * 1. WebSocket × session — 4001, "Credential expired".
 * 2. WebSocket × API token — the same.
 * 3. Audit stream × session — the stream ends.
 * 4. The seam only shortens: a second call asking for a later expiry moves
 *    nothing, and the socket still closes at the first deadline.
 *
 * API token × audit stream is not here: the stock audit stream admits sessions
 * only on both spines.
 *
 * Cross-process only.
 *
 * @module
 */

import { assert, beforeAll, describe } from 'vitest';

import { check_db_invariants_and_close_after_all } from '../db_invariants.ts';

import { heartbeat_action_spec } from '../../actions/heartbeat.ts';
import {
	WS_CLOSE_CREDENTIAL_EXPIRED_REASON,
	WS_CLOSE_SESSION_REVOKED
} from '../../actions/transports.ts';
import { ROLE_ADMIN } from '../../auth/role_schema.ts';
import { SSE_CONNECTED_COMMENT } from '../../realtime/sse_constants.ts';
import { rpc_call_non_browser } from '../rpc_helpers.ts';
import { create_sse_transport } from '../transports/sse_transport.ts';
import { type WsClient, WS_CROSS_PROCESS_TIMEOUT_MS } from '../transports/ws_client.ts';
import { create_admitted_ws_transport } from '../transports/ws_transport.ts';
import { type BackendCapabilities, requires, test_if } from './capabilities.ts';
import type { TestAccount } from '../test_app.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import { SPINE_RPC_PATH, SPINE_SSE_PATH } from './spine_surface_constants.ts';
import { open_session_ws, to_session_cookie, type WsEndpointTarget } from './ws_endpoint.ts';

/**
 * The shortened lifetime each case gives its credentials, in seconds. Long enough
 * for the connection to open and answer before the deadline, which each case checks.
 */
const EXPIRY_SECONDS = 2;

/**
 * How long past `EXPIRY_SECONDS` a case waits for the close, counted from once the
 * connection is open and has answered. Wide for a loaded machine, and bounded so a
 * missing close fails rather than hangs.
 */
const CLOSE_GRACE_MS = 4000;

/**
 * The deadline counts from the seam's call, and the connection opens after
 * it; a close sooner than this after the call came before the deadline.
 */
const EARLIEST_CLOSE_MS = EXPIRY_SECONDS * 1000 - 300;

export interface CredentialDeadlineCrossTestOptions extends WsEndpointTarget {
	/** Fixture producer (`default_cross_process_setup(handle)`), called once for the suite. */
	readonly setup_test: SetupTest;
	/** Backend capability flags — the WebSocket cases gate on `ws`, the stream case on `sse`. */
	readonly capabilities: BackendCapabilities;
	/**
	 * The audit-log stream path.
	 *
	 * @default '/api/admin/audit/stream'
	 */
	readonly sse_path?: string;
	/**
	 * JSON-RPC endpoint path, serving `_testing_shorten_credential_expiry`.
	 *
	 * @default '/api/rpc'
	 */
	readonly rpc_path?: string;
	/**
	 * Roles each account this suite opens a socket for is created with, for a
	 * backend whose WS upgrade requires a role (an admin-gated `/api/ws`
	 * refuses a roleless account's upgrade). Each must be admin-grantable, since
	 * the fixture offers it.
	 *
	 * @default []
	 */
	readonly ws_account_roles?: ReadonlyArray<string>;
}

export const describe_credential_deadline_cross_tests = (
	options: CredentialDeadlineCrossTestOptions
): void => {
	const {
		setup_test,
		capabilities,
		base_url,
		ws_path,
		sse_path = SPINE_SSE_PATH,
		rpc_path = SPINE_RPC_PATH,
		ws_account_roles = []
	} = options;
	const ws_account = { roles: [...ws_account_roles] };

	/**
	 * Pull `account`'s credential expiries in to `seconds` from now through the
	 * daemon-token seam, returning when it was called.
	 */
	const shorten = async (
		fixture: TestFixture,
		account: TestAccount,
		seconds: number
	): Promise<{ called_at: number; sessions: number; api_tokens: number }> => {
		const called_at = performance.now();
		const result = await rpc_call_non_browser({
			app: fixture.fresh_transport({ origin: null }),
			path: rpc_path,
			method: '_testing_shorten_credential_expiry',
			params: { account_id: account.account.id, seconds },
			headers: fixture.create_daemon_token_headers()
		});
		if (!result.ok) {
			assert.fail(`_testing_shorten_credential_expiry failed: ${JSON.stringify(result)}`);
		}
		const counts = result.result as { sessions: number; api_tokens: number };
		return { called_at, ...counts };
	};

	/**
	 * Assert `client` is open short of the deadline, then closes with 4001
	 * "Credential expired" at it.
	 */
	const assert_closes_at_deadline = async (client: WsClient, called_at: number): Promise<void> => {
		// open and dispatching before the deadline
		assert.deepStrictEqual(await client.request(heartbeat_action_spec.method, {}, { id: 1 }), {});
		assert.ok(
			await client.wait_for_close(EXPIRY_SECONDS * 1000 + CLOSE_GRACE_MS),
			'the socket did not close at its credential deadline'
		);
		const elapsed = performance.now() - called_at;
		assert.ok(
			elapsed >= EARLIEST_CLOSE_MS,
			`closed ${Math.round(elapsed)}ms in, before the deadline`
		);
		assert.strictEqual(client.close_code, WS_CLOSE_SESSION_REVOKED);
		assert.strictEqual(client.close_reason, WS_CLOSE_CREDENTIAL_EXPIRED_REASON);
	};

	describe.concurrent('credential deadline (cross-process)', () => {
		// One reset for the suite: the cases share no state past it, since each
		// mints its own account and the seam touches only that account.
		let suite_fixture: TestFixture | null = null;
		check_db_invariants_and_close_after_all(() => suite_fixture);
		beforeAll(async () => {
			if (capabilities.ws || capabilities.sse) suite_fixture = await setup_test();
		});
		const get_fixture = (): TestFixture => {
			assert.ok(suite_fixture, 'the suite fixture was not set up');
			return suite_fixture;
		};

		test_if(
			requires(capabilities, ['ws']),
			'a session socket closes with 4001 "Credential expired" at the deadline',
			async () => {
				const fixture = get_fixture();
				const account = await fixture.create_account(ws_account);
				const { called_at, sessions } = await shorten(fixture, account, EXPIRY_SECONDS);
				assert.ok(sessions >= 1, 'the seam shortened the account session');

				const client = await open_session_ws(options, account, {
					admitted: true,
					default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
				});
				try {
					await assert_closes_at_deadline(client, called_at);
				} finally {
					await client.close();
				}
			}
		);

		test_if(
			requires(capabilities, ['ws']),
			'an API token socket closes with 4001 "Credential expired" at the deadline',
			async () => {
				const fixture = get_fixture();
				const account = await fixture.create_account(ws_account);
				const { called_at, api_tokens } = await shorten(fixture, account, EXPIRY_SECONDS);
				assert.ok(api_tokens >= 1, 'the seam shortened the account API token');

				// a bearer outside a browser context: no Origin, no cookie
				const client = await create_admitted_ws_transport({
					base_url,
					ws_path,
					cookies: [],
					origin: null,
					headers: { Authorization: `Bearer ${account.api_token}` },
					default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
				});
				try {
					await assert_closes_at_deadline(client, called_at);
				} finally {
					await client.close();
				}
			}
		);

		test_if(
			requires(capabilities, ['sse']),
			'a session audit stream ends at the deadline',
			async () => {
				const fixture = get_fixture();
				const account = await fixture.create_account({ roles: [ROLE_ADMIN] });
				const { called_at } = await shorten(fixture, account, EXPIRY_SECONDS);

				const sse = await create_sse_transport({
					base_url,
					sse_path,
					cookies: [to_session_cookie(account)],
					origin: base_url
				});
				try {
					assert.strictEqual(
						(await sse.read_frame()) + '\n\n',
						SSE_CONNECTED_COMMENT,
						'the stream opened'
					);
					assert.ok(
						await sse.wait_for_close(EXPIRY_SECONDS * 1000 + CLOSE_GRACE_MS),
						'the stream did not end at its credential deadline'
					);
					const elapsed = performance.now() - called_at;
					assert.ok(
						elapsed >= EARLIEST_CLOSE_MS,
						`ended ${Math.round(elapsed)}ms in, before the deadline`
					);
				} finally {
					await sse.close();
				}
			}
		);

		test_if(
			requires(capabilities, ['ws']),
			'the expiry seam only shortens: a later expiry moves nothing',
			async () => {
				const fixture = get_fixture();
				const account = await fixture.create_account(ws_account);
				const { called_at } = await shorten(fixture, account, EXPIRY_SECONDS);
				// asks for a minute; the credentials stay due at the first deadline
				await shorten(fixture, account, 60);

				const client = await open_session_ws(options, account, {
					admitted: true,
					default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
				});
				try {
					await assert_closes_at_deadline(client, called_at);
				} finally {
					await client.close();
				}
			}
		);
	});
};
