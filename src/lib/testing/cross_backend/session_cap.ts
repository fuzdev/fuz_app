import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the **per-account concurrent-session cap**
 * over real HTTP.
 *
 * Both spines cap concurrent sessions per account (the TS
 * `query_session_enforce_limit` / `DEFAULT_MAX_SESSIONS`, the Rust
 * `create_capped_session`). This suite holds each to the same behavior:
 *
 * - **the cap bounds concurrent sessions, by eviction not refusal** — logging in
 *   `max_sessions + 1` times succeeds every time (a login is never denied for
 *   being the one over the line), every one of the newest `max_sessions`
 *   cookies resolves afterward, and the account lists exactly `max_sessions`
 *   sessions.
 * - **the evicted session is the oldest, and only it** — the first login's
 *   cookie no longer authenticates once the cap is exceeded.
 * - **the session list marks the caller's own session `is_current`** — each
 *   login's `account_session_find` marks exactly one row, its own, over HTTP
 *   and (when `ws` mounts the account actions) over a socket the login
 *   opened, and a bearer or daemon-token caller's list marks none (no session
 *   authenticated it), even when a session cookie rides beside the daemon
 *   token.
 * - **an evicted session's socket is closed** (when `ws` is supplied) — the cap
 *   deletes the session row, and an admitted WebSocket doesn't re-read its
 *   session, so the login that evicts it must close the socket it opened
 *   (`WS_CLOSE_SESSION_REVOKED` with its reason), once the eviction has
 *   committed, and leave a socket on a session it kept open and dispatching.
 * - **concurrent logins at the cap all succeed** and leave the account at
 *   exactly the cap. The logins of one account take turns on its row lock, so
 *   each evicts against a count holding the ones before it; without that, two
 *   logins each count without the other's row and both commit above the cap.
 *   The burst shows the race only when it happens, so a pass doesn't prove the
 *   lock, and a backend on a one-connection engine serializes the burst whatever
 *   it locks.
 *
 * **Why `max_sessions + 1` logins and not `max_sessions`.** The account holds
 * sessions before the first login: `create_account` leaves two, signup's and its
 * own login's. After `max_sessions + 1` more, the newest `max_sessions` are all
 * this case's logins and the first of them is evicted, however many sessions the
 * account began with.
 *
 * **Cross-process only**: each login is held on its own `fresh_transport` and
 * identified by that transport's cookie jar, and an in-process transport has no
 * jar.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import { heartbeat_action_spec } from '../../actions/heartbeat.ts';
import {
	WS_CLOSE_SESSION_REVOKED,
	WS_CLOSE_SESSION_REVOKED_REASON
} from '../../actions/transports.ts';
import { DEFAULT_MAX_SESSIONS } from '../../auth/account_route_schema.ts';
import { AccountSessionFindOutput } from '../../auth/account_action_specs.ts';
import { DEFAULT_TEST_PASSWORD } from '../test_credentials.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import { WS_CROSS_PROCESS_TIMEOUT_MS } from '../transports/ws_client.ts';
import { create_ws_transport } from '../transports/ws_transport.ts';
import { requires, test_if, type BackendCapabilities } from './capabilities.ts';
import { cross_rpc_call, expect_output } from './cross_rpc.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import { login_fresh_session } from './session_login.ts';
import {
	SPINE_ACCOUNT_LOGIN_PATH,
	SPINE_ACCOUNT_STATUS_PATH,
	SPINE_RPC_PATH
} from './spine_surface_constants.ts';
import type { WsEndpointTarget } from './ws_endpoint.ts';

export interface SessionCapCrossTestOptions {
	/** Per-test fixture producer (cross-process only — see the module doc). */
	readonly setup_test: SetupTest;
	/**
	 * The backend's declared capabilities: the socket cases gate on `ws`, the
	 * session-list-over-a-socket case on `ws_account_actions` too.
	 */
	readonly capabilities: Pick<BackendCapabilities, 'ws' | 'ws_account_actions'>;
	/**
	 * The cap both spines enforce: the TS route default and the Rust `const`. A
	 * consumer that overrides `max_sessions` on the TS side passes its value here.
	 *
	 * @default DEFAULT_MAX_SESSIONS
	 */
	readonly max_sessions?: number;
	/**
	 * REST login route path.
	 *
	 * @default SPINE_ACCOUNT_LOGIN_PATH
	 */
	readonly login_path?: string;
	/**
	 * REST account-status route path.
	 *
	 * @default SPINE_ACCOUNT_STATUS_PATH
	 */
	readonly status_path?: string;
	/**
	 * JSON-RPC endpoint path, for the session lists.
	 *
	 * @default SPINE_RPC_PATH
	 */
	readonly rpc_path?: string;
	/**
	 * Where the backend's WebSocket endpoint is, for the socket cases. Pass it when
	 * the backend has a WS transport. Omitted, those cases skip, and one whose
	 * capability flags all hold is then a skip to declare in `expected_skips`
	 * (`test_if`).
	 */
	readonly ws?: WsEndpointTarget;
	/**
	 * Roles for the accounts whose logins open a socket, for a backend whose WS
	 * upgrade requires a role (an admin-gated `/api/ws` refuses a roleless
	 * account's upgrade). The session-list case over HTTP creates its account with
	 * them too. Each must be admin-grantable, since the fixture offers it.
	 *
	 * @default []
	 */
	readonly ws_account_roles?: ReadonlyArray<string>;
}

export const describe_session_cap_cross_tests = (options: SessionCapCrossTestOptions): void => {
	const { setup_test, capabilities, ws, ws_account_roles = [] } = options;
	const max_sessions = options.max_sessions ?? DEFAULT_MAX_SESSIONS;
	const login_path = options.login_path ?? SPINE_ACCOUNT_LOGIN_PATH;
	const status_path = options.status_path ?? SPINE_ACCOUNT_STATUS_PATH;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	// each test's setup resets the accounts, so a literal username is free
	const username = 'session_cap_user';

	const login = (fixture: TestFixture, label: string): Promise<FetchTransport> =>
		login_fresh_session(fixture, {
			login_path,
			username,
			password: DEFAULT_TEST_PASSWORD,
			// a refused login past the cap is the defect, not a test fault
			label: `${label} (the cap evicts, it never refuses)`
		});

	/** `account_session_find` on a transport: the listed ids, and those marked current. */
	const find_on = async (
		transport: FetchTransport,
		headers: Record<string, string>,
		label: string
	): Promise<{ ids: Array<string>; current: Array<string> }> => {
		const { sessions } = expect_output(
			await cross_rpc_call(transport, rpc_path, 'account_session_find', undefined, headers),
			AccountSessionFindOutput
		);
		assert.ok(sessions.length > 0, `${label}: the account lists its sessions`);
		return {
			ids: sessions.map((s) => s.id).sort(),
			current: sessions.filter((s) => s.is_current).map((s) => s.id)
		};
	};

	describe('per-account session cap parity', () => {
		test(`logging in ${
			max_sessions + 1
		} times evicts the oldest session (the newest ${max_sessions} resolve, the first does not)`, async () => {
			const fixture = await setup_test();
			await fixture.create_account({ username, password_value: DEFAULT_TEST_PASSWORD });

			// held oldest-first
			const sessions: Array<FetchTransport> = [];
			for (let i = 0; i < max_sessions + 1; i++) {
				sessions.push(await login(fixture, `login ${i + 1}/${max_sessions + 1}`));
			}

			/** `GET /status` on one login's transport: 200 authenticated, 401 not. */
			const status_on = async (transport: FetchTransport): Promise<number> => {
				const res = await transport(status_path, { method: 'GET' });
				await res.text();
				return res.status;
			};

			// every one of the newest `max_sessions` still resolves — so the cap
			// evicts the oldest, not every session but the newest
			const newest = sessions.slice(1);
			const newest_statuses = await Promise.all(newest.map(status_on));
			assert.deepStrictEqual(
				newest_statuses,
				newest.map(() => 200),
				`each of the newest ${max_sessions} sessions must still resolve — the cap must evict ` +
					'the oldest, not refuse and not evict more'
			);
			assert.strictEqual(
				await status_on(sessions[0]!),
				401,
				`the oldest session must be evicted once the account exceeds ${max_sessions} sessions ` +
					'(a spine with no cap authenticates this cookie)'
			);
			// and the account holds exactly the cap — the logins pushed out
			// whatever it held before them, and nothing past them
			const { sessions: listed } = expect_output(
				await cross_rpc_call(
					newest[newest.length - 1]!,
					rpc_path,
					'account_session_find',
					undefined,
					{}
				),
				AccountSessionFindOutput
			);
			assert.strictEqual(
				listed.length,
				max_sessions,
				`the account must hold exactly ${max_sessions} sessions after the cap evicts`
			);
		});

		test(`${
			max_sessions * 3
		} concurrent logins all succeed and leave exactly ${max_sessions} sessions`, async () => {
			const fixture = await setup_test();
			await fixture.create_account({ username, password_value: DEFAULT_TEST_PASSWORD });
			const burst = max_sessions * 3;
			// each asserts its own 200
			const sessions = await Promise.all(
				Array.from({ length: burst }, (_, i) =>
					login(fixture, `concurrent login ${i + 1}/${burst}`)
				)
			);
			let listed: number | null = null;
			for (const transport of sessions) {
				const result = await cross_rpc_call(
					transport,
					rpc_path,
					'account_session_find',
					undefined,
					{}
				);
				// an evicted login's transport is the anonymous caller
				if (!result.ok) continue;
				listed = expect_output(result, AccountSessionFindOutput).sessions.length;
				break;
			}
			assert.strictEqual(
				listed,
				max_sessions,
				`the account must hold exactly ${max_sessions} sessions after a concurrent burst — ` +
					'each login evicting against the sessions committed before it'
			);
		});

		test("the session list marks the caller's own session current, and none for a bearer or daemon token", async () => {
			const fixture = await setup_test();
			const account = await fixture.create_account({
				username,
				password_value: DEFAULT_TEST_PASSWORD,
				roles: [...ws_account_roles]
			});
			const first = await login(fixture, 'the first login');
			const second = await login(fixture, 'the second login');

			const on_first = await find_on(first, {}, 'the first login');
			const on_second = await find_on(second, {}, 'the second login');
			assert.strictEqual(
				on_first.current.length,
				1,
				'the first login sees exactly one current session'
			);
			assert.strictEqual(
				on_second.current.length,
				1,
				'the second login sees exactly one current session'
			);
			assert.notStrictEqual(
				on_first.current[0],
				on_second.current[0],
				'each login sees its own session as current — computed per request, not the newest row'
			);
			assert.deepStrictEqual(on_second.ids, on_first.ids);

			const on_bearer = await find_on(
				fixture.fresh_transport({ origin: null }),
				account.create_bearer_headers(),
				'a bearer caller'
			);
			assert.deepStrictEqual(on_bearer.current, [], 'no session authenticated a bearer caller');
			assert.deepStrictEqual(on_bearer.ids, on_first.ids);

			const on_daemon = await find_on(
				fixture.fresh_transport({ origin: null }),
				fixture.create_daemon_token_headers(),
				'a daemon-token caller'
			);
			assert.deepStrictEqual(on_daemon.current, [], 'no session authenticated a daemon token');

			// the daemon token wins over a session cookie sent beside it, so the
			// cookie's session — the keeper's own, listed here — isn't current
			const on_keeper = await find_on(
				fixture.fresh_transport({ origin: null }),
				fixture.create_session_headers(),
				"the keeper's session"
			);
			assert.strictEqual(on_keeper.current.length, 1, "the keeper's cookie lists its session");
			const on_daemon_with_cookie = await find_on(
				fixture.fresh_transport({ origin: null }),
				fixture.create_daemon_token_headers(fixture.create_session_headers()),
				'a daemon-token caller sending a session cookie'
			);
			assert.deepStrictEqual(on_daemon_with_cookie.ids, on_keeper.ids);
			assert.deepStrictEqual(
				on_daemon_with_cookie.current,
				[],
				'a daemon token authenticated the request, not the cookie beside it'
			);
		});

		test_if(
			requires(capabilities, ['ws', 'ws_account_actions'], ws !== undefined),
			"the session list over a socket marks the socket's own session current",
			async () => {
				assert.ok(ws !== undefined);
				const fixture = await setup_test();
				await fixture.create_account({
					username,
					password_value: DEFAULT_TEST_PASSWORD,
					roles: [...ws_account_roles]
				});
				const first = await login(fixture, 'the first login');
				await login(fixture, 'the second login');
				const on_first = await find_on(first, {}, 'the first login');
				assert.strictEqual(
					on_first.current.length,
					1,
					'the first login sees exactly one current session'
				);
				const client = await create_ws_transport({
					base_url: ws.base_url,
					ws_path: ws.ws_path,
					cookies: first.cookies(),
					origin: ws.origin,
					default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
				});
				try {
					const result = await client.request('account_session_find', undefined, { id: 1 });
					const parsed = parse(AccountSessionFindOutput, result);
					assert.ok(parsed.ok, `the socket's session list parses (got ${JSON.stringify(result)})`);
					const current = parsed.value.sessions.filter((s) => s.is_current).map((s) => s.id);
					assert.deepStrictEqual(
						current,
						on_first.current,
						"the first login's socket sees exactly its own session as current"
					);
				} finally {
					await client.close();
				}
			}
		);

		// `max_sessions` further logins leave the watched session outside the
		// newest `max_sessions`, so it is evicted whatever sessions the account
		// held before it. A socket on the first of those logins — inside the newest
		// `max_sessions` throughout — must stay open: the eviction closes the
		// evicted session's sockets, not the account's.
		test_if(
			requires(capabilities, ['ws'], ws !== undefined),
			'a session the cap evicts has its open socket closed',
			async () => {
				const fixture = await setup_test();
				await fixture.create_account({
					username,
					password_value: DEFAULT_TEST_PASSWORD,
					roles: [...ws_account_roles]
				});
				const open_socket = (transport: FetchTransport) =>
					create_ws_transport({
						base_url: ws!.base_url,
						ws_path: ws!.ws_path,
						cookies: transport.cookies(),
						origin: ws!.origin,
						default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
					});
				const victim = await login(fixture, 'the login whose socket is watched');
				const client = await open_socket(victim);
				let survivor: Awaited<ReturnType<typeof open_socket>> | null = null;
				try {
					// admitted and dispatching before the evicting logins
					await client.request(heartbeat_action_spec.method, {}, { id: 1 });
					for (let i = 0; i < max_sessions; i++) {
						const evicting = await login(fixture, `evicting login ${i + 1}/${max_sessions}`);
						if (i === 0) {
							survivor = await open_socket(evicting);
							await survivor.request(heartbeat_action_spec.method, {}, { id: 1 });
						}
					}
					const closed = await client.wait_for_close(2000);
					assert.ok(
						closed,
						`the socket of a session evicted past ${max_sessions} sessions did not close within 2s`
					);
					assert.strictEqual(client.close_code, WS_CLOSE_SESSION_REVOKED);
					assert.strictEqual(client.close_reason, WS_CLOSE_SESSION_REVOKED_REASON);
					// the socket on a session the cap kept still dispatches — the reply is
					// the barrier: a close the eviction sent it lands ahead of it
					assert.ok(survivor, 'the surviving socket was opened');
					assert.deepStrictEqual(
						await survivor.request(heartbeat_action_spec.method, {}, { id: 2 }),
						{},
						"a kept session's socket must still dispatch"
					);
					assert.strictEqual(survivor.close_code, null, "a kept session's socket must stay open");
				} finally {
					await Promise.all([client.close(), survivor?.close()]);
				}
			}
		);
	});
};
