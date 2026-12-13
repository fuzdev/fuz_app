import '../assert_dev_env.ts';

/**
 * Cross-process WebSocket round-trip suite — the cross-process counterpart
 * to the in-process `testing/ws_round_trip.ts` harness.
 *
 * Where the in-process harness drives `register_action_ws` against a fake
 * Hono upgrade (no wire), this suite performs a **real** `WebSocket`
 * upgrade against a spawned backend via `create_ws_transport` (the `ws`
 * npm package), so the actual upgrade handshake + per-connection auth +
 * JSON-RPC dispatch over the socket are exercised end-to-end. It is the
 * only coverage of the spawned binary's live WS path — the standard
 * cross-process bundle (`describe_standard_cross_process_tests`) omits WS
 * by design, so consumers call this alongside it.
 *
 * **Consumer-agnostic**, apart from the cases `rpc_path` and
 * `capabilities.ws_account_actions` gate. Every other case drives the
 * `heartbeat` protocol action, which
 * `assert_ws_endpoints_include_protocol_actions` guarantees is present on
 * every WS endpoint — so the suite needs no knowledge of a consumer's domain
 * WS methods. It validates the transport, not the domain.
 *
 * Three cases mirror the upgrade route `register_action_ws` mounts (origin
 * check → `require_auth` → dispatch): an authenticated upgrade round-trips
 * `heartbeat` (the first case), an anonymous upgrade is refused 401, and a
 * disallowed-origin upgrade carrying the keeper's valid session is refused 403
 * (after the spine-parity cases). Per-connection auth is enforced at upgrade
 * time (not per message), so the negative cases assert the upgrade itself is
 * refused, at its status (`WsUpgradeRefusedError`), rather than a per-message
 * error frame.
 *
 * Spine-parity cases follow the first. Both spines admit a connection only after
 * re-reading its credential, and requests that arrive first wait for that
 * rather than being dropped: requests sent the moment the socket opens are all
 * answered, and — gated on `capabilities.ws_handshake_pipelining`, with the
 * ordering forced — so are frames written in the same TCP write as the upgrade
 * request (driven through `connect_raw_ws`, since a client library sends
 * nothing before its `open` event). `heartbeat` answers the parameterless
 * shapes (absent, `{}`) and refuses a declared param with `invalid_params`, and a
 * message over the backend's cap (`max_message_bytes`, default
 * `DEFAULT_WS_MAX_MESSAGE_BYTES`) closes the socket with
 * `WS_CLOSE_MESSAGE_TOO_BIG` and `WS_CLOSE_MESSAGE_TOO_BIG_REASON`.
 *
 * The cases after the refused upgrades (gated on `rpc_path`) cover
 * server-initiated close.
 * Per-message dispatch never re-checks credential validity, so an open socket
 * ends only when a revocation closes it — which every revocation does, once
 * its transaction commits, and every close here is asserted with
 * `WS_CLOSE_SESSION_REVOKED` and `WS_CLOSE_SESSION_REVOKED_REASON`, so a
 * dropped connection can't pass for one. An authenticated socket is dropped
 * when the account's sessions are revoked over the keeper's session channel
 * (`account_session_revoke_all`), and when its account is deleted
 * (`account_delete`, also gated on `capabilities.account_lifecycle`). The
 * rest of the revocation table follows, each closing a second account's
 * socket:
 * `account_token_revoke` closes the revoked token's bearer socket and leaves
 * a socket on the account's other token open; `admin_token_revoke_all`,
 * `POST /password`, and `account_purge` (also gated on
 * `capabilities.account_lifecycle`) close the account's bearer and session
 * sockets, and `POST /logout` and `account_session_revoke` of the caller's own
 * session close only the socket of the session they end,
 * the account's bearer socket and a second session's socket each answering a
 * request after it — the rows `create_account_revocations` shares with the SSE
 * suite;
 * and a token the per-account cap evicts (`max_tokens` further mints) has its
 * bearer socket closed. Omit `rpc_path` to skip them
 * (consumers without the standard account and admin actions on their RPC
 * endpoint).
 *
 * The last cases are gated on `capabilities.ws_account_actions` — the backend's
 * WS endpoint mounts the self-service account actions: a socket that revokes
 * its own sessions *over that socket* is closed with
 * `WS_CLOSE_SESSION_REVOKED` after reading the reply to its request — both
 * spines answer the revoking request ahead of the close, so the caller is
 * never left without an answer. Under the same gate (and
 * `rpc_path`), a socket mints an API token over WS and the token's
 * `token_create` audit row is read back after `_testing_drain_effects` — the
 * barrier a WS mutation needs, since a WS reply can precede its audit write.
 * The binary's `create_testing_actions` mount provides the drain.
 *
 * Gated on `capabilities.ws` — backends without an end-to-end WS transport
 * skip (the cases still surface as `.skip` in the report). Cross-process
 * only: `create_ws_transport` needs a real bound socket, so wire it from a
 * `*.cross.test.ts` file, never an in-process setup.
 *
 * @module
 */

import { assert, describe } from 'vitest';

import { heartbeat_action_spec } from '../../actions/heartbeat.ts';
import {
	DEFAULT_WS_MAX_MESSAGE_BYTES,
	WS_CLOSE_MESSAGE_TOO_BIG,
	WS_CLOSE_MESSAGE_TOO_BIG_REASON,
	WS_CLOSE_SESSION_REVOKED,
	WS_CLOSE_SESSION_REVOKED_REASON
} from '../../actions/transports.ts';
import {
	account_session_revoke_all_action_spec,
	account_token_create_action_spec,
	account_token_revoke_action_spec,
	TokenCreateOutput,
	TokenRevokeOutput
} from '../../auth/account_action_specs.ts';
import { DEFAULT_MAX_TOKENS } from '../../auth/account_route_schema.ts';
import { account_delete_action_spec } from '../../auth/admin_action_specs.ts';
import { ERROR_FORBIDDEN_ORIGIN } from '../../http/error_schemas.ts';
import { JSONRPC_ERROR_CODES } from '../../http/jsonrpc_errors.ts';
import {
	is_response_for,
	type JsonrpcErrorResponseFrame,
	type JsonrpcSuccessResponseFrame,
	type WsClient,
	WS_CROSS_PROCESS_TIMEOUT_MS
} from '../transports/ws_client.ts';
import { create_admitted_ws_transport, create_ws_transport } from '../transports/ws_transport.ts';
import {
	connect_raw_ws,
	is_raw_ws_close,
	RAW_WS_OPCODE_TEXT
} from '../transports/ws_raw_client.ts';
import { create_rpc_post_init } from '../rpc_helpers.ts';
import { DEFAULT_TEST_PASSWORD } from '../test_credentials.ts';
import { list_audit_events } from './audit_cross_helpers.ts';
import { type BackendCapabilities, requires, test_if } from './capabilities.ts';
import { cross_rpc_call, expect_output } from './cross_rpc.ts';
import { create_account_revocations } from './revocation_drivers.ts';
import type { TestAccount } from '../test_app.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import { login_fresh_session } from './session_login.ts';
import {
	SPINE_ACCOUNT_LOGIN_PATH,
	SPINE_ACCOUNT_LOGOUT_PATH,
	SPINE_ACCOUNT_PASSWORD_PATH
} from './spine_surface_constants.ts';
import {
	assert_ws_upgrade_refused,
	open_session_ws,
	type WsEndpointTarget
} from './ws_endpoint.ts';

/** Origin guaranteed to fail the `http://localhost:*` allowlist the test backends run with. */
const DISALLOWED_ORIGIN = 'http://disallowed.example';

/** Configuration for `describe_cross_process_ws_tests`. */
export interface CrossProcessWsTestOptions extends WsEndpointTarget {
	/**
	 * Per-test fixture producer (`default_cross_process_setup(handle)`).
	 * The authenticated cases upgrade on the fresh-per-test keeper's session
	 * cookie (`open_session_ws`).
	 */
	readonly setup_test: SetupTest;
	/** Backend capability flags; every case gates on `capabilities.ws`. */
	readonly capabilities: BackendCapabilities;
	/**
	 * RPC endpoint path (e.g. `/api/rpc`) used by the close-on-revoke case to
	 * fire `account_session_revoke_all` over the keeper's session channel.
	 * When omitted, that case is skipped — it depends on the standard account
	 * actions being mounted on the RPC endpoint.
	 */
	readonly rpc_path?: string;
	/**
	 * The backend's inbound WebSocket message cap, in bytes — the
	 * oversized-message case sends a message just past it. Defaults to
	 * `DEFAULT_WS_MAX_MESSAGE_BYTES`; pass the consumer's value when it raises
	 * the server cap.
	 */
	readonly max_message_bytes?: number;
	/** REST logout route path, for the logout close case. Default `/api/account/logout`. */
	readonly logout_path?: string;
	/**
	 * REST login route path, for the logout case's second session of the
	 * account. Default `/api/account/login`.
	 */
	readonly login_path?: string;
	/** REST password-change route path, for its close case. Default `/api/account/password`. */
	readonly password_path?: string;
	/**
	 * The backend's per-account API token cap, which the token-cap close case
	 * mints past. Defaults to `DEFAULT_MAX_TOKENS`; `null` (a backend with the
	 * cap disabled) skips the case.
	 */
	readonly max_tokens?: number | null;
	/**
	 * Roles each second account whose socket a revocation case watches is created
	 * with, for a
	 * backend whose WS upgrade requires a role (an admin-gated `/api/ws`
	 * refuses a roleless account's upgrade). Each must be admin-grantable — the
	 * fixture offers it. Default none.
	 */
	readonly ws_account_roles?: ReadonlyArray<string>;
}

/**
 * Register the cross-process WS round-trip suite over a real upgrade: authed
 * `heartbeat` round-trip, `heartbeat`'s parameterless-shape contract, an
 * oversized message closing with `WS_CLOSE_MESSAGE_TOO_BIG`, anonymous-upgrade
 * refusal, disallowed-origin refusal, and — when `rpc_path` is supplied —
 * each listed revocation (session and token revokes, admin revoke-all, logout,
 * password change, token-cap eviction, account delete and purge) closing the
 * live socket, plus a
 * self-revoking socket reading its reply before its close, and a WS mutation's
 * audit row read back after `_testing_drain_effects`.
 */
export const describe_cross_process_ws_tests = (options: CrossProcessWsTestOptions): void => {
	const {
		setup_test,
		capabilities,
		base_url,
		ws_path,
		origin,
		rpc_path,
		max_message_bytes = DEFAULT_WS_MAX_MESSAGE_BYTES,
		logout_path = SPINE_ACCOUNT_LOGOUT_PATH,
		login_path = SPINE_ACCOUNT_LOGIN_PATH,
		password_path = SPINE_ACCOUNT_PASSWORD_PATH,
		ws_account_roles = []
	} = options;
	const max_tokens = options.max_tokens === undefined ? DEFAULT_MAX_TOKENS : options.max_tokens;

	const open_authed = async (): Promise<WsClient> => {
		const fixture = await setup_test();
		return open_session_ws(options, fixture, {
			admitted: false,
			default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
		});
	};

	describe('cross-process websocket', () => {
		test_if(
			requires(capabilities, ['ws']),
			'authenticated upgrade round-trips heartbeat',
			async () => {
				const client = await open_authed();
				try {
					const result = await client.request(heartbeat_action_spec.method, {}, { id: 1 });
					assert.deepStrictEqual(result, {}, 'heartbeat returns an empty result over the wire');
				} finally {
					await client.close();
				}
			}
		);

		// Both spines answer the handshake before the connection is admitted
		// (the credential is re-read in between) and dispatch nothing until it
		// is. Requests that reach the backend first must wait for that
		// admission — not be dropped by it, and not run ahead of it.
		test_if(
			requires(capabilities, ['ws']),
			'requests sent the moment the socket opens are all answered',
			async () => {
				const client = await open_authed();
				try {
					const ids = [1, 2, 3];
					// back to back, with no round trip first — these may reach the
					// backend while the connection is still pending admission
					await Promise.all(
						ids.map((id) =>
							client.send({ jsonrpc: '2.0', id, method: heartbeat_action_spec.method })
						)
					);
					const frames = await Promise.all(
						ids.map((id) =>
							client.wait_for<JsonrpcSuccessResponseFrame | JsonrpcErrorResponseFrame>(
								is_response_for(id)
							)
						)
					);
					for (const frame of frames) {
						assert.ok('result' in frame, JSON.stringify(frame));
						assert.deepStrictEqual(frame.result, {});
					}
					assert.strictEqual(client.close_code, null);
				} finally {
					await client.close();
				}
			}
		);

		// The same contract with the ordering forced: frames written in the same
		// TCP write as the upgrade request are in the backend's hands before it
		// can have admitted anything.
		test_if(
			requires(capabilities, ['ws', 'ws_handshake_pipelining']),
			'frames sent with the handshake are answered once the connection is admitted',
			async () => {
				const fixture = await setup_test();
				const url = new URL(base_url);
				const ids = [1, 2, 3];
				const client = await connect_raw_ws({
					hostname: url.hostname,
					port: url.port ? Number(url.port) : 80,
					path: ws_path,
					headers: {
						Cookie: fixture.transport.cookies().join('; '),
						Origin: origin ?? base_url
					},
					pipelined: ids.map((id) =>
						JSON.stringify({ jsonrpc: '2.0', id, method: heartbeat_action_spec.method })
					)
				});
				try {
					for (const id of ids) {
						const frame = await client.wait_for(
							(f) =>
								f.opcode === RAW_WS_OPCODE_TEXT &&
								(JSON.parse(f.payload.toString('utf-8')) as { id?: unknown }).id === id,
							WS_CROSS_PROCESS_TIMEOUT_MS
						);
						assert.deepStrictEqual(JSON.parse(frame.payload.toString('utf-8')), {
							jsonrpc: '2.0',
							id,
							result: {}
						});
					}
					assert.ok(!client.frames.some(is_raw_ws_close), 'the socket stays open');
				} finally {
					client.destroy();
				}
			}
		);

		// `heartbeat` is parameterless on both spines (`s.void` /
		// `require_void_params`): the empty shapes are the no-arg call, and a
		// declared param is `invalid_params`, not ignored.
		test_if(
			requires(capabilities, ['ws']),
			'heartbeat admits only the parameterless shapes',
			async () => {
				const client = await open_authed();
				try {
					const cases: Array<[number, Record<string, unknown>, boolean]> = [
						[1, {}, true],
						[2, { params: {} }, true],
						[3, { params: { stray: 1 } }, false]
					];
					for (const [id, params, ok] of cases) {
						await client.send({
							jsonrpc: '2.0',
							id,
							method: heartbeat_action_spec.method,
							...params
						});
						const frame = await client.wait_for<
							JsonrpcSuccessResponseFrame | JsonrpcErrorResponseFrame
						>(is_response_for(id));
						const label = JSON.stringify(params);
						if (ok) {
							assert.ok('result' in frame, `${label}: ${JSON.stringify(frame)}`);
							assert.deepStrictEqual(frame.result, {}, label);
						} else {
							assert.ok('error' in frame, `${label}: ${JSON.stringify(frame)}`);
							assert.strictEqual(frame.error.code, JSONRPC_ERROR_CODES.invalid_params, label);
						}
					}
				} finally {
					await client.close();
				}
			}
		);

		// Both spines cap an inbound message (`DEFAULT_WS_MAX_MESSAGE_BYTES` by
		// default) and close the socket on a larger one rather than replying,
		// lingering so the close frame and its reason arrive.
		test_if(
			requires(capabilities, ['ws']),
			'an oversized message closes the socket with WS_CLOSE_MESSAGE_TOO_BIG',
			async () => {
				const client = await open_authed();
				try {
					await client.send({
						jsonrpc: '2.0',
						id: 1,
						method: heartbeat_action_spec.method,
						params: { pad: 'x'.repeat(max_message_bytes) }
					});
					const closed = await client.wait_for_close(WS_CROSS_PROCESS_TIMEOUT_MS);
					assert.ok(
						closed,
						`socket did not close within ${WS_CROSS_PROCESS_TIMEOUT_MS}ms of an oversized message`
					);
					assert.strictEqual(client.close_code, WS_CLOSE_MESSAGE_TOO_BIG);
					assert.strictEqual(client.close_reason, WS_CLOSE_MESSAGE_TOO_BIG_REASON);
				} finally {
					// the server may reset the connection under the unread tail
					await client.close().catch(() => {});
				}
			}
		);

		// Per-connection auth fires at upgrade time (`require_auth`), so an
		// anonymous socket never opens — the upgrade is refused outright, as
		// unauthenticated: any other failure (a crash, a wrong path) is not this.
		test_if(requires(capabilities, ['ws']), 'anonymous upgrade is refused with 401', async () => {
			await assert_ws_upgrade_refused(
				() => create_ws_transport({ base_url, ws_path, cookies: [], origin }),
				401
			);
		});

		// The upgrade carries the keeper's valid session, so only the origin check
		// can refuse it: a backend with none would admit the socket, and one
		// checking origin after auth still answers 403 here, not 401.
		test_if(
			requires(capabilities, ['ws']),
			'disallowed-origin upgrade is refused with 403',
			async () => {
				const fixture = await setup_test();
				const refusal = await assert_ws_upgrade_refused(
					() =>
						create_ws_transport({
							base_url,
							ws_path,
							cookies: fixture.transport.cookies(),
							origin: DISALLOWED_ORIGIN
						}),
					403
				);
				// a runtime that drops an upgrade refusal's body (`ws_refusal_body`
				// false) is held to the status alone; a body that is sent is asserted
				if (capabilities.ws_refusal_body || refusal.body !== '') {
					const body: unknown = JSON.parse(refusal.body);
					assert.strictEqual((body as { error?: unknown }).error, ERROR_FORBIDDEN_ORIGIN);
				}
			}
		);

		// Every revocation closes with 4001 "Session revoked" — the code and its
		// reason, so a dropped connection (1006) or a crash can't pass for one.
		const assert_revoked_close = async (client: WsClient, label: string): Promise<void> => {
			assert.ok(await client.wait_for_close(2000), `socket did not close within 2s after ${label}`);
			assert.strictEqual(client.close_code, WS_CLOSE_SESSION_REVOKED, label);
			assert.strictEqual(client.close_reason, WS_CLOSE_SESSION_REVOKED_REASON, label);
		};

		// A bearer socket opens outside a browser context (no Origin, no cookie),
		// as a CLI client's would.
		const open_bearer = (token: string): Promise<WsClient> =>
			create_admitted_ws_transport({
				base_url,
				ws_path,
				cookies: [],
				origin: null,
				headers: { Authorization: `Bearer ${token}` },
				default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
			});

		const open_session = (account: TestAccount): Promise<WsClient> =>
			open_session_ws(options, account, {
				admitted: true,
				default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
			});

		/**
		 * Open each socket in turn, run `fn` over them, and close every socket
		 * that opened — also when a later open fails, so a refused upgrade leaves
		 * no socket registered on the shared backend for the rest of the run.
		 *
		 * Every close is awaited whatever the others do. When the open or `fn`
		 * failed, that error propagates and a close error is dropped, so it never
		 * hides the case's own failure; when they succeeded, the first close error
		 * is thrown, so a transport error surfacing at close still fails the case.
		 */
		const with_sockets = async <const T extends ReadonlyArray<() => Promise<WsClient>>>(
			opens: T,
			fn: (...clients: { -readonly [K in keyof T]: WsClient }) => Promise<void>
		): Promise<void> => {
			const clients: Array<WsClient> = [];
			try {
				for (const open of opens) clients.push(await open());
				await fn(...(clients as { -readonly [K in keyof T]: WsClient }));
			} catch (error) {
				await Promise.allSettled(clients.map((c) => c.close()));
				throw error;
			}
			const closes = await Promise.allSettled(clients.map((c) => c.close()));
			for (const close of closes) {
				if (close.status === 'rejected') throw close.reason;
			}
		};

		// Per-message dispatch never re-checks credential validity, so a live
		// socket drops only when a revocation closes it. Revoke the keeper's
		// sessions over its own session channel → the handler's post-commit
		// close ends the socket. Gated on `rpc_path` (depends on the standard
		// account actions on the RPC endpoint).
		test_if(
			requires(capabilities, ['ws'], rpc_path !== undefined),
			'session revocation closes the live socket',
			async () => {
				const fixture = await setup_test();
				const client = await open_session_ws(options, fixture, {
					admitted: false,
					default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
				});
				try {
					// Confirm the socket dispatches before revoking, so a failed
					// close assertion can't be confused with a dead connection.
					await client.request(heartbeat_action_spec.method, {}, { id: 1 });
					const res = await fixture.transport(
						rpc_path!,
						create_rpc_post_init(account_session_revoke_all_action_spec.method)
					);
					assert.strictEqual(
						res.status,
						200,
						`account_session_revoke_all RPC failed (status=${res.status})`
					);
					await assert_revoked_close(client, 'account_session_revoke_all');
				} finally {
					await client.close();
				}
			}
		);

		// A soft-deleted account's credentials stop authenticating, and its open
		// socket must end with them: the tombstone revokes every session and
		// token, and the handler closes the account's connections once that has
		// committed. The keeper deletes a second account whose socket is open.
		test_if(
			requires(capabilities, ['ws', 'account_lifecycle'], rpc_path !== undefined),
			'an account delete closes the live socket of the deleted account',
			async () => {
				const fixture = await setup_test();
				const target = await fixture.create_account({
					username: 'ws_delete_target',
					roles: [...ws_account_roles]
				});
				const client = await open_session_ws(options, target, {
					admitted: false,
					default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
				});
				try {
					// admitted and dispatching before the delete, so a failed close
					// assertion can't be confused with a dead connection
					await client.request(heartbeat_action_spec.method, {}, { id: 1 });
					const res = await fixture.transport(
						rpc_path!,
						create_rpc_post_init(account_delete_action_spec.method, {
							account_id: target.account.id
						})
					);
					assert.strictEqual(res.status, 200, `account_delete RPC failed (status=${res.status})`);
					await assert_revoked_close(client, 'account_delete');
				} finally {
					await client.close();
				}
			}
		);

		// The rest of the revocation table (docs/security.md §Closing on
		// Revocation), one case per revocation, each closing a socket of a second
		// account with 4001 "Session revoked".

		/** Mint a token for `account` over its own session. */
		const mint_token = async (
			fixture: TestFixture,
			account: TestAccount,
			name: string
		): Promise<TokenCreateOutput> =>
			expect_output(
				await cross_rpc_call(
					fixture.fresh_transport(),
					rpc_path!,
					account_token_create_action_spec.method,
					{ name, scope: { kind: 'full' }, lifetime: { kind: 'eternal' } },
					account.create_session_headers()
				),
				TokenCreateOutput
			);

		// `account_token_revoke` closes the revoked token's connections and no
		// others: a socket on the account's other token stays open.
		test_if(
			requires(capabilities, ['ws'], rpc_path !== undefined),
			"account_token_revoke closes the revoked token's bearer socket only",
			async () => {
				const fixture = await setup_test();
				const target = await fixture.create_account({
					username: 'ws_token_revoke',
					roles: [...ws_account_roles]
				});
				const minted = await mint_token(fixture, target, 'ws revoke probe');
				await with_sockets(
					[() => open_bearer(minted.token), () => open_bearer(target.api_token)],
					async (revoked, other) => {
						const res = expect_output(
							await cross_rpc_call(
								fixture.fresh_transport(),
								rpc_path!,
								account_token_revoke_action_spec.method,
								{ token_id: minted.id },
								target.create_session_headers()
							),
							TokenRevokeOutput
						);
						assert.strictEqual(res.revoked, true);
						await assert_revoked_close(revoked, 'account_token_revoke');
						// the account's other token keeps its socket
						assert.deepStrictEqual(
							await other.request(heartbeat_action_spec.method, {}, { id: 2 }),
							{}
						);
						assert.strictEqual(other.close_code, null);
					}
				);
			}
		);

		// The revocations of `revocation_drivers.ts`, shared with the SSE suite.
		// An account-wide one closes the account's connections — its bearer
		// socket, and its session socket too. A session-scoped one (logout, a
		// revoke of the current session) closes the socket of the session it was sent on, and leaves the
		// account's bearer socket and another session's socket open, each proven
		// by a reply after the close.
		// Without `rpc_path` the rows still register, as skipped cases, and never
		// run — so the empty path is never sent.
		const revocations = create_account_revocations({
			rpc_path: rpc_path ?? '',
			logout_path,
			password_path
		});
		for (const { label, slug, needs, closes, revoke } of revocations) {
			if (closes === 'session') {
				test_if(
					requires(capabilities, ['ws', ...needs], rpc_path !== undefined),
					`${label} closes only its session's socket`,
					async () => {
						const fixture = await setup_test();
						const target = await fixture.create_account({
							username: `ws_revoke_${slug}`,
							password_value: DEFAULT_TEST_PASSWORD,
							roles: [...ws_account_roles]
						});
						// a second login, a second session of the same account on its own jar
						const second = await login_fresh_session(fixture, {
							login_path,
							username: target.account.username,
							password: DEFAULT_TEST_PASSWORD,
							label: 'the second login'
						});
						await with_sockets(
							[
								() => open_session(target),
								() => open_bearer(target.api_token),
								() =>
									create_admitted_ws_transport({
										base_url,
										ws_path,
										cookies: second.cookies(),
										origin: origin ?? base_url,
										default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
									})
							],
							async (session, bearer, other_session) => {
								await revoke(fixture, target);
								await assert_revoked_close(session, `${label} (its session socket)`);
								// the credentials it didn't end keep their sockets
								for (const [what, client] of [
									['bearer socket', bearer],
									['other session socket', other_session]
								] as const) {
									assert.deepStrictEqual(
										await client.request(heartbeat_action_spec.method, {}, { id: 2 }),
										{},
										`${label}: the ${what} still answers`
									);
									assert.strictEqual(client.close_code, null, `${label}: the ${what} stays open`);
								}
							}
						);
					}
				);
				continue;
			}
			test_if(
				requires(capabilities, ['ws', ...needs], rpc_path !== undefined),
				`${label} closes the account's bearer and session sockets`,
				async () => {
					const fixture = await setup_test();
					const target = await fixture.create_account({
						username: `ws_revoke_${slug}`,
						password_value: DEFAULT_TEST_PASSWORD,
						roles: [...ws_account_roles]
					});
					await with_sockets(
						[() => open_bearer(target.api_token), () => open_session(target)],
						async (bearer, session) => {
							await revoke(fixture, target);
							await assert_revoked_close(bearer, `${label} (bearer socket)`);
							await assert_revoked_close(session, `${label} (session socket)`);
						}
					);
				}
			);
		}

		// `max_tokens` further mints leave the watched token outside the newest
		// `max_tokens`, so the cap evicts it whatever tokens the account held
		// before it, and its socket closes once the evicting mint commits.
		test_if(
			requires(capabilities, ['ws'], rpc_path !== undefined && max_tokens !== null),
			'a token the cap evicts has its bearer socket closed',
			async () => {
				const fixture = await setup_test();
				const target = await fixture.create_account({
					username: 'ws_token_cap',
					roles: [...ws_account_roles]
				});
				const watched = await mint_token(fixture, target, 'ws cap victim');
				const client = await open_bearer(watched.token);
				try {
					for (let i = 0; i < max_tokens!; i++) {
						await mint_token(fixture, target, `ws cap filler ${i}`);
					}
					await assert_revoked_close(client, `${max_tokens} further token mints`);
				} finally {
					await client.close();
				}
			}
		);

		// A socket that revokes the session it is running on. Its request is
		// answered first, the close following from behind the revocation's
		// commit. A caller left with only the close cannot tell a completed
		// revocation from a dropped connection.
		test_if(
			requires(capabilities, ['ws', 'ws_account_actions']),
			'a socket that revokes its own sessions reads the reply, then the revocation close',
			async () => {
				const client = await open_authed();
				try {
					await client.request(heartbeat_action_spec.method, {}, { id: 1 });
					const revoke_id = 2;
					await client.send({
						jsonrpc: '2.0',
						id: revoke_id,
						method: account_session_revoke_all_action_spec.method
					});
					await assert_revoked_close(client, 'revoking its own sessions');
					// frames arrive in wire order and nothing arrives after the
					// close, so a reply in hand was written ahead of it
					const reply = client.messages.find(is_response_for(revoke_id)) as
						JsonrpcSuccessResponseFrame | JsonrpcErrorResponseFrame | undefined;
					assert.ok(reply, 'the reply must reach the caller before the close');
					assert.ok('result' in reply, JSON.stringify(reply));
					const result = reply.result as { ok?: boolean; count?: number };
					assert.strictEqual(result.ok, true);
					assert.ok((result.count ?? 0) >= 1, "at least the socket's own session was revoked");
				} finally {
					await client.close();
				}
			}
		);

		// A WS mutation is answered before its effects flush, so its audit row
		// can land after the reply. `_testing_drain_effects` is the barrier: once
		// it returns, the row is visible on either spine.
		test_if(
			requires(capabilities, ['ws', 'ws_account_actions'], rpc_path !== undefined),
			"a WS mutation's audit row is visible after _testing_drain_effects",
			async () => {
				const fixture = await setup_test();
				const client = await open_session_ws(options, fixture, {
					admitted: false,
					default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
				});
				try {
					await client.request(
						account_token_create_action_spec.method,
						{
							name: 'ws drain probe',
							scope: { kind: 'full' },
							lifetime: { kind: 'eternal' }
						},
						{ id: 1 }
					);
				} finally {
					await client.close();
				}

				// `_testing_reset` wiped audit_log at setup, so the mint is the only
				// token_create event
				const events = await list_audit_events(fixture, { event_type: 'token_create' }, rpc_path);
				assert.strictEqual(events.length, 1, JSON.stringify(events));
				assert.strictEqual(events[0]!.outcome, 'success');
				assert.strictEqual(events[0]!.account_id, fixture.account.id);
			}
		);
	});
};
