import '../assert_dev_env.ts';

/**
 * Cross-process **server-initiated `peer/ping`** suite — the machinery
 * proof for ActionPeer (a backend initiating a JSON-RPC request to a
 * connected client and awaiting its typed reply). The sibling of the
 * one-way notification suite (`role_grant_offer_notification_ws.ts`),
 * extended from server→client *notifications* to server→client
 * *request/response*.
 *
 * `peer/ping` is `initiator: both`: the client→server direction already
 * exists as `heartbeat`; the new server→client direction is what this
 * exercises. The observable trigger is the client invoking the `peer/ping`
 * **action** over its own socket — the handler turns around and *initiates*
 * a `peer/ping` request back to that socket, awaits the client's echo,
 * validates it against `PingResponse`, and returns the validated shape. So
 * one client RPC drives the whole round-trip, and every outcome
 * (success / `Timeout` / wrong-shape / client-error) surfaces as that RPC's
 * wire response — directly assertable.
 *
 * The client side attaches an `on_request` responder **at construction**
 * (via `create_ws_transport`'s seam) so the server-initiated request is
 * answered as soon as it arrives. Security negatives use the raw
 * `WsClient.send` to inject unsolicited / cross-connection frames.
 *
 * **Per-spec auth.** `peer/ping` is `auth: public` (a liveness echo is
 * non-sensitive); the WS upgrade itself still
 * authenticates, so the suite drives it over the keeper's session.
 *
 * Gated on `capabilities.peer_request`, which a backend declares once it
 * mounts `peer/ping` on a WS endpoint and the HTTP RPC endpoint — the TS
 * spine binaries (`ConnectionRegistry.request_connection`) and the
 * Rust spine both do. Cross-process only: `create_ws_transport` needs a real bound
 * socket, so wire it from a `*.cross.test.ts`.
 *
 * @module
 */

import { assert, describe } from 'vitest';

import { rpc_call } from '../rpc_helpers.ts';
import {
	is_response_for,
	type JsonrpcErrorResponseFrame,
	type JsonrpcSuccessResponseFrame,
	type WsClient,
	type WsRequestResponder,
	WS_CROSS_PROCESS_TIMEOUT_MS
} from '../transports/ws_client.ts';
import { create_jsonrpc_request, is_jsonrpc_request } from '../../http/jsonrpc_helpers.ts';
import { type BackendCapabilities, requires, test_if } from './capabilities.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';
import { open_session_ws, type WsEndpointTarget } from './ws_endpoint.ts';

// The wire literals below are deliberate independent copies of the
// producers' constants (`actions/peer_ping.ts` on TS, `REASON_PEER_*` /
// `PEER_PING_METHOD` on Rust) — parity by test, not codegen. The harness
// asserts the bytes on the wire, so importing the producer would make a
// renamed-value regression invisible on both sides at once. Names track the
// producers'.

/** Wire method (both directions). Mirrors the Rust `PEER_PING_METHOD`. */
const PEER_PING_METHOD = 'peer/ping';

/** Stable `data.reason` discriminators — the cross-impl wire contract. */
const REASON_PEER_TIMEOUT = 'peer_timeout';
const REASON_PEER_PING_INVALID_REPLY = 'peer_ping_invalid_reply';
const REASON_PEER_PING_NONCE_MISMATCH = 'peer_ping_nonce_mismatch';
const REASON_PEER_NO_TRANSPORT = 'peer_no_transport';

/**
 * The server-side deadline of the per-connection isolation case — generous,
 * so the forged reply and the barrier behind it land inside it under load.
 */
const ISOLATION_DEADLINE_MS = 5000;

/** A reply payload that satisfies the Rust `PingResponse` shape. */
const valid_reply = (nonce: number) => ({ nonce, protocol_version: 1 });

/** Configuration for `describe_peer_ping_ws_tests`. */
export interface PeerPingWsTestOptions extends WsEndpointTarget {
	/** Per-test fixture producer (`default_cross_process_setup(handle, ...)`). */
	readonly setup_test: SetupTest;
	/** Backend capability flags; every case gates on `capabilities.peer_request`. */
	readonly capabilities: BackendCapabilities;
}

/**
 * Register the server-initiated `peer/ping` suite — a positive round-trip
 * plus the security negatives
 * (unsolicited-response rejection, per-connection id isolation, never-reply
 * `Timeout`, wrong-shape reply rejection, a reply echoing another nonce
 * refused as a mismatch, plus client-error forwarding, the
 * reading of a malformed client error, and the HTTP no-transport path).
 * Gated on `capabilities.peer_request`.
 */
export const describe_peer_ping_ws_tests = (options: PeerPingWsTestOptions): void => {
	const { setup_test, capabilities } = options;

	// -- shared helpers -------------------------------------------------------

	/** Open a WS transport on the fixture's session, with an optional responder. */
	const open_ws = (fixture: TestFixture, on_request?: WsRequestResponder): Promise<WsClient> =>
		open_session_ws(options, fixture, {
			admitted: false,
			on_request,
			default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
		});

	/** A responder that echoes a valid `PingResponse` for every `peer/ping`. */
	const echo_responder: WsRequestResponder = (req) => {
		const nonce = (req.params as { nonce?: number } | undefined)?.nonce ?? 0;
		return { result: valid_reply(nonce) };
	};

	/**
	 * Invoke `peer/ping` over the socket and return the **raw** response
	 * frame (success or error) so the negatives can assert on
	 * `error.data.reason`. The client wait is generous (longer than any
	 * server-side `timeout_ms`) so the server's own outcome is what we read.
	 */
	const ping_raw = (
		ws: WsClient,
		id: number,
		params: unknown
	): Promise<JsonrpcSuccessResponseFrame | JsonrpcErrorResponseFrame> =>
		ws
			.send(create_jsonrpc_request(PEER_PING_METHOD, params as never, id))
			.then(() =>
				ws.wait_for<JsonrpcSuccessResponseFrame | JsonrpcErrorResponseFrame>(
					is_response_for(id),
					8000
				)
			);

	const error_reason = (frame: JsonrpcErrorResponseFrame): unknown =>
		(frame.error.data as { reason?: unknown } | undefined)?.reason;

	// -- tests ----------------------------------------------------------------

	describe('peer/ping server-initiated request (cross-process)', () => {
		test_if(
			requires(capabilities, ['peer_request']),
			'a client peer/ping round-trips: server pings back, validates the echo, returns it',
			async () => {
				const fixture = await setup_test();
				const ws = await open_ws(fixture, echo_responder);
				try {
					const result = await ws.request<{ nonce: number; protocol_version: number }>(
						PEER_PING_METHOD,
						{ nonce: 42 },
						{ id: 1, timeout_ms: 8000 }
					);
					assert.strictEqual(result.nonce, 42, 'the server echoes the issued nonce back');
					assert.strictEqual(typeof result.protocol_version, 'number');
				} finally {
					await ws.close();
				}
			}
		);

		test_if(
			requires(capabilities, ['peer_request']),
			'a never-replying client yields a server-side Timeout (the liveness signal)',
			async () => {
				const fixture = await setup_test();
				// Responder swallows the ping (returns nothing) — the half-open peer.
				const ws = await open_ws(fixture, () => undefined);
				try {
					// Short server-side deadline so the negative runs fast.
					const frame = await ping_raw(ws, 2, { nonce: 1, timeout_ms: 300 });
					assert.ok('error' in frame, 'a swallowed ping must error, not succeed');
					assert.strictEqual(error_reason(frame), REASON_PEER_TIMEOUT);
				} finally {
					await ws.close();
				}
			}
		);

		test_if(
			requires(capabilities, ['peer_request']),
			'a wrong-shape reply is rejected at the validation boundary, never handed to the caller',
			async () => {
				const fixture = await setup_test();
				// Reply that fails `PingResponse` validation (nonce wrong type,
				// protocol_version missing).
				const ws = await open_ws(fixture, () => ({
					result: { nonce: 'not-a-number' }
				}));
				try {
					const frame = await ping_raw(ws, 3, { nonce: 1, timeout_ms: 2000 });
					assert.ok('error' in frame, 'a malformed reply must error, not return garbage');
					assert.strictEqual(error_reason(frame), REASON_PEER_PING_INVALID_REPLY);
				} finally {
					await ws.close();
				}
			}
		);

		test_if(
			requires(capabilities, ['peer_request']),
			'a reply echoing another nonce is refused as a mismatch',
			async () => {
				const fixture = await setup_test();
				// a well-shaped reply whose nonce isn't the one issued
				const ws = await open_ws(fixture, (request) => ({
					result: valid_reply(((request.params as { nonce?: number } | undefined)?.nonce ?? 0) + 1)
				}));
				try {
					const frame = await ping_raw(ws, 4, { nonce: 1, timeout_ms: 2000 });
					assert.ok('error' in frame, 'a mismatched echo must error, not succeed');
					assert.strictEqual(error_reason(frame), REASON_PEER_PING_NONCE_MISMATCH);
				} finally {
					await ws.close();
				}
			}
		);

		// A newer client may add reply fields: both spines read the reply
		// forward-compatibly (serde's default / `safe_parse_dropping_unknown_keys`)
		// and return only the declared shape.
		test_if(
			requires(capabilities, ['peer_request']),
			'a reply with an undeclared key is accepted and the key is dropped',
			async () => {
				const fixture = await setup_test();
				const ws = await open_ws(fixture, (req) => {
					const nonce = (req.params as { nonce?: number } | undefined)?.nonce ?? 0;
					return { result: { ...valid_reply(nonce), added_later: true } };
				});
				try {
					const frame = await ping_raw(ws, 6, { nonce: 5, timeout_ms: 2000 });
					assert.ok('result' in frame, `expected success, got ${JSON.stringify(frame)}`);
					assert.deepStrictEqual(frame.result, valid_reply(5));
				} finally {
					await ws.close();
				}
			}
		);

		test_if(
			requires(capabilities, ['peer_request']),
			'a client JSON-RPC error reply surfaces as the action error (ClientError forwarded)',
			async () => {
				const fixture = await setup_test();
				const ws = await open_ws(fixture, () => ({
					error: { code: -32603, message: 'client refused', data: { reason: 'client_says_no' } }
				}));
				try {
					const frame = await ping_raw(ws, 4, { nonce: 1, timeout_ms: 2000 });
					assert.ok('error' in frame, 'a client error reply must surface as an error');
					assert.strictEqual(frame.error.code, -32603);
					assert.strictEqual(error_reason(frame), 'client_says_no');
				} finally {
					await ws.close();
				}
			}
		);

		// The client is untrusted: both spines read its error reply to a base-set
		// code (anything else, a consumer's code included, is internal_error) and
		// a string message (else 'peer error'), keeping a present `data` as sent.
		test_if(
			requires(capabilities, ['peer_request']),
			'a client error reply off the base set is read to internal_error, never forwarded raw',
			async () => {
				const fixture = await setup_test();
				const cases: Array<{ error: unknown; code: number; message: string; data?: unknown }> = [
					{
						error: { code: -32050, message: 'consumer code', data: { reason: 'client_says_no' } },
						code: -32603,
						message: 'consumer code',
						data: { reason: 'client_says_no' }
					},
					{
						error: { code: -32005.5, message: 42, data: null },
						code: -32603,
						message: 'peer error',
						data: null
					},
					{ error: null, code: -32603, message: 'peer error' },
					{
						error: { code: -32002, message: 'base code', data: 'kept' },
						code: -32002,
						message: 'base code',
						data: 'kept'
					}
				];
				for (const [i, c] of cases.entries()) {
					const ws = await open_ws(fixture, () => ({ error: c.error as never }));
					try {
						const frame = await ping_raw(ws, 10 + i, { nonce: 1, timeout_ms: 2000 });
						const label = JSON.stringify(c.error);
						assert.ok('error' in frame, `${label}: a client error reply must surface as an error`);
						assert.strictEqual(frame.error.code, c.code, label);
						assert.strictEqual(frame.error.message, c.message, label);
						if ('data' in c) {
							assert.deepStrictEqual(frame.error.data, c.data, label);
						} else {
							assert.notOk('data' in frame.error, label);
						}
					} finally {
						await ws.close();
					}
				}
			}
		);

		test_if(
			requires(capabilities, ['peer_request']),
			'an unsolicited response is dropped: it resolves nothing and the socket survives',
			async () => {
				const fixture = await setup_test();
				const ws = await open_ws(fixture, echo_responder);
				try {
					// Inject a reply for an id the server never issued on this socket.
					await ws.send({ jsonrpc: '2.0', id: 's999999', result: valid_reply(7) });
					// A legitimate round-trip still works → the junk frame neither
					// crashed the read loop nor corrupted the pending registry.
					const result = await ws.request<{ nonce: number }>(
						PEER_PING_METHOD,
						{ nonce: 99 },
						{ id: 5, timeout_ms: 8000 }
					);
					assert.strictEqual(result.nonce, 99);
				} finally {
					await ws.close();
				}
			}
		);

		test_if(
			requires(capabilities, ['peer_request']),
			'a reply on socket B never resolves a request issued on socket A (per-connection isolation)',
			async () => {
				const fixture = await setup_test();
				// A has NO responder, so the inbound server-initiated request is
				// surfaced as a message A can observe (to learn its server id);
				// A never answers it.
				const ws_a = await open_ws(fixture);
				const ws_b = await open_ws(fixture, echo_responder);
				try {
					// A invokes peer/ping; don't await yet — observe the
					// server→client request first. The deadline is long enough
					// that B's forged reply below is processed well inside it,
					// so A's timeout can only come from isolation.
					const ping_promise = ping_raw(ws_a, 6, {
						nonce: 1,
						timeout_ms: ISOLATION_DEADLINE_MS
					});
					let a_answered = false;
					void ping_promise.then(
						() => {
							a_answered = true;
						},
						// a failure elsewhere closes the socket under this wait; that case's
						// own error is the one to report
						() => {}
					);

					// The server-initiated request A received (id "sN", nonce 1).
					const inbound = await ws_a.wait_for(
						(m): m is { id: number | string; params: { nonce: number } } =>
							is_jsonrpc_request(m) && m.method === PEER_PING_METHOD,
						WS_CROSS_PROCESS_TIMEOUT_MS
					);

					// B replies for A's id — a cross-connection echo. Correct
					// isolation drops it (not pending on B), so A still times out.
					await ws_b.send({
						jsonrpc: '2.0',
						id: inbound.id,
						result: valid_reply(inbound.params.nonce)
					});
					// The barrier: a round-trip on B the server answers only after
					// reading the forged reply ahead of it on the same socket, so
					// once it lands the forged reply has been processed.
					const barrier = await ws_b.request<{ nonce: number }>(
						PEER_PING_METHOD,
						{ nonce: 7 },
						{ id: 7, timeout_ms: 8000 }
					);
					assert.strictEqual(barrier.nonce, 7);
					const answered_before_barrier = a_answered;

					const frame = await ping_promise;
					assert.ok('error' in frame, "B's cross-connection reply must not resolve A's request");
					assert.strictEqual(error_reason(frame), REASON_PEER_TIMEOUT);
					assert.ok(
						!answered_before_barrier,
						`A's ${ISOLATION_DEADLINE_MS}ms deadline ran out before B's forged reply was ` +
							'processed, so the timeout proves nothing about isolation'
					);
				} finally {
					await ws_a.close();
					await ws_b.close();
				}
			}
		);

		test_if(
			requires(capabilities, ['peer_request']),
			'peer/ping over HTTP (no return socket) is rejected as no-transport',
			async () => {
				const fixture = await setup_test();
				const res = await rpc_call({
					app: fixture.transport,
					path: SPINE_RPC_PATH,
					method: PEER_PING_METHOD,
					params: { nonce: 1 },
					headers: fixture.create_session_headers()
				});
				assert.isFalse(res.ok, 'HTTP peer/ping has no socket to ping');
				if (!res.ok) {
					assert.strictEqual(
						(res.error.data as { reason?: unknown } | undefined)?.reason,
						REASON_PEER_NO_TRANSPORT
					);
				}
			}
		);
	});
};
