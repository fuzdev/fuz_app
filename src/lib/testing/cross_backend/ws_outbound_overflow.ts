import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the **per-connection outbound bound** over a
 * real upgrade.
 *
 * Both spines hold what waits to be written to one WebSocket to a byte budget,
 * 4 MiB by default (`ConnectionRegistryOptions.outbound_queue_bytes`, and the
 * Rust `fuz_realtime` outbound queue). A frame that doesn't fit closes the socket
 * with `WS_CLOSE_OUTBOUND_OVERFLOW` and `WS_CLOSE_OUTBOUND_OVERFLOW_REASON`, which
 * are wire contract.
 *
 * It drives the backend's `_testing_flood_notifications` action, which queues
 * a burst of notifications onto the caller's own connection in one synchronous
 * run, so the overflow is deterministic whether or not the client is reading.
 * The bursts are sized for the default budget: one of 3 MiB has to fit, and one
 * of 32 MiB has to overflow.
 *
 * Pongs are outside that budget: the runtime answers a ping itself. A client that
 * pings and reads nothing is dropped where the backend declares
 * `capabilities.ws_unread_ping_cut`, and on every backend a burst of pings from a
 * client that reads is answered whole.
 *
 * What the suite does **not** assert, because it is each implementation's own:
 * how many frames accepted before the overflow reach the client (the Rust
 * spine discards them all; the TS spine may deliver the first), and the exact
 * boundary a burst of tiny frames overflows at.
 *
 * The flood action's method names, limits, and refusal reason are independent
 * copies of the producers' constants, so a value changed on one side fails here.
 * The close code and reason are imported from `actions/transports.ts`, so this
 * suite catches a change to those only when run against the Rust spine.
 *
 * The flood action is gated on the daemon token, so the flooding socket
 * upgrades with it and no `Origin` (both spines discard a daemon token
 * presented in a browser context). Cross-process only (`create_ws_transport`
 * and `connect_raw_ws` need a real bound socket).
 *
 * @module
 */

import { wait } from '@fuzdev/fuz_util/async.ts';
import { assert, describe } from 'vitest';

import { create_jsonrpc_request } from '../../http/jsonrpc_helpers.ts';
import {
	WS_CLOSE_OUTBOUND_OVERFLOW,
	WS_CLOSE_OUTBOUND_OVERFLOW_REASON
} from '../../actions/transports.ts';
import { create_admitted_ws_transport } from '../transports/ws_transport.ts';
import {
	connect_raw_ws,
	is_raw_ws_close,
	RAW_WS_OPCODE_PONG,
	RAW_WS_OPCODE_TEXT,
	type RawWsClient
} from '../transports/ws_raw_client.ts';
import {
	is_notification,
	is_response_for,
	type JsonrpcErrorResponseFrame,
	type JsonrpcNotificationFrame,
	type WsClient,
	WS_CROSS_PROCESS_TIMEOUT_MS
} from '../transports/ws_client.ts';
import { type BackendCapabilities, requires, test_if } from './capabilities.ts';
import { cross_rpc_call } from './cross_rpc.ts';
import { create_rpc_request_text } from '../rpc_helpers.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import { open_session_ws, to_session_cookie, type WsEndpointTarget } from './ws_endpoint.ts';

const FLOOD_METHOD = '_testing_flood_notifications';
const FLOOD_NOTIFICATION_METHOD = '_testing_flood';
const HEARTBEAT_METHOD = 'heartbeat';
const INVALID_PARAMS = -32602;
const REASON_NO_CONNECTION = 'no_connection';

const MIB = 1024 * 1024;

/** A burst far inside the default budget. */
const FITS = { count: 3, size: 8 } as const;
/**
 * A burst of 3 MiB in megabyte frames: charged at most a little over 3 MiB with
 * its envelopes and overhead, inside the 4 MiB default budget. Frames this large
 * can back up the socket, and the later ones then wait for it to drain.
 */
const LARGE_FITS = { count: 3, size: MIB } as const;
/** A burst of 32 MiB — eight times the default budget. */
const OVERFLOWS = { count: 32, size: MIB } as const;
/** One mebibyte past the action's `count` × `size` limit. */
const REFUSED = { count: 65, size: MIB } as const;

/** The most notifications one flood call may ask for. */
const FLOOD_MAX_COUNT = 65_536;
/** The largest payload one flood call may ask for. */
const FLOOD_MAX_SIZE = 16 * MIB;
/** The most payload bytes (`count` × `size`) one flood call may ask for. */
const FLOOD_MAX_TOTAL_BYTES = 64 * MIB;

/**
 * A `count` and `size`, each within its own limit, whose product is exactly
 * one byte past `FLOOD_MAX_TOTAL_BYTES` (the factors of 2^26 + 1).
 */
const FLOOD_ONE_BYTE_PAST_TOTAL = { count: 265, size: 253_241 } as const;

/**
 * Calls at and one past each of the flood action's limits, sent over HTTP. Both
 * spines check the limits, then the connection, then build the payload, so no
 * burst is allocated. Each "past" call holds the other axis at zero, or both axes
 * within their own limit, so one limit alone decides it.
 */
const FLOOD_LIMIT_CASES: ReadonlyArray<{
	readonly name: string;
	readonly params: { readonly count: number; readonly size: number };
	readonly within: boolean;
}> = [
	{ name: 'count at its limit', params: { count: FLOOD_MAX_COUNT, size: 1 }, within: true },
	{ name: 'count past its limit', params: { count: FLOOD_MAX_COUNT + 1, size: 0 }, within: false },
	{ name: 'size at its limit', params: { count: 1, size: FLOOD_MAX_SIZE }, within: true },
	{ name: 'size past its limit', params: { count: 0, size: FLOOD_MAX_SIZE + 1 }, within: false },
	{
		name: 'count × size at its limit, both axes at theirs or under',
		params: { count: FLOOD_MAX_TOTAL_BYTES / FLOOD_MAX_SIZE, size: FLOOD_MAX_SIZE },
		within: true
	},
	{
		name: 'count × size at its limit, count at its own',
		params: { count: FLOOD_MAX_COUNT, size: FLOOD_MAX_TOTAL_BYTES / FLOOD_MAX_COUNT },
		within: true
	},
	{
		name: 'count × size past its limit, each axis within its own',
		params: { count: FLOOD_MAX_COUNT, size: FLOOD_MAX_TOTAL_BYTES / FLOOD_MAX_COUNT + 1 },
		within: false
	},
	{
		// the smallest step past the product limit: the row above overshoots it by
		// `FLOOD_MAX_COUNT` bytes, so alone it misses a limit loose by fewer
		name: 'count × size one byte past its limit',
		params: FLOOD_ONE_BYTE_PAST_TOTAL,
		within: false
	}
];

/**
 * Flood params as raw JSON text, for the spellings `JSON.stringify` loses,
 * and whether each is within the limits (so refused for no connection).
 */
const FLOOD_SPELLING_CASES: ReadonlyArray<{
	readonly params_json: string;
	readonly within: boolean;
}> = [
	{ params_json: '{"count":3.0,"size":8}', within: true },
	{ params_json: '{"count":1e1,"size":0}', within: true },
	{ params_json: '{"count":-0,"size":0}', within: true },
	{ params_json: '{"count":0,"size":8.0}', within: true },
	{ params_json: '{"count":1.5,"size":0}', within: false },
	{ params_json: '{"count":-1.0,"size":0}', within: false }
];

/**
 * How many pings a client that reads sends in one write. Under the count of
 * unsent pongs `ws` cuts a socket at (60): it counts them as it parses a chunk,
 * before the client can have read one.
 */
const READ_PINGS = 50;
/** The most a ping may carry, so each pong costs the server the most it can. */
const PING_PAYLOAD_BYTES = 125;
/** One mebibyte of pings on the wire, or just under: 6 bytes of header and mask each. */
const PINGS_PER_MIB = Math.floor(MIB / (PING_PAYLOAD_BYTES + 6));
/**
 * What the client that reads nothing sends at once, in mebibytes: about what the
 * kernel's buffers of one loopback connection hold, so the server's pongs soon
 * have nowhere to go.
 */
const UNREAD_PINGS_MIB = 16;
/**
 * What it goes on sending each second after that, until it is dropped. A trickle,
 * so a backend that holds every pong is found out by this test's timeout, not by
 * running out of memory.
 */
const UNREAD_PINGS_MIB_PER_SECOND = 2;
/** Twice the 10 s write deadline both spines have. */
const UNREAD_PINGS_TIMEOUT_MS = 20_000;

const LARGE_BURST_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 15_000;

export interface WsOutboundOverflowCrossTestOptions extends WsEndpointTarget {
	/** Per-test fixture producer (`default_cross_process_setup(handle)`). */
	readonly setup_test: SetupTest;
	/** Backend capability flags. The socket cases gate on `ws`, the over-HTTP ones on `rpc_path` alone. */
	readonly capabilities: BackendCapabilities;
	/**
	 * The backend's RPC endpoint path, which must mount
	 * `_testing_flood_notifications` too. Omitted, the over-HTTP cases are skipped.
	 */
	readonly rpc_path?: string;
}

/**
 * Register the outbound-overflow parity suite over a real upgrade: a burst
 * within the budget arrives whole, one past it closes the socket with
 * `WS_CLOSE_OUTBOUND_OVERFLOW` and no response, and the account's other
 * connection is unaffected. A burst past the flood action's own limits is
 * refused, and the socket stays open. A client that pings and reads its pongs
 * gets them all, and one that reads none is dropped
 * (`capabilities.ws_unread_ping_cut`).
 *
 * The backend must mount `_testing_flood_notifications` on `ws_path`: without it
 * the cases fail, they don't skip.
 */
export const describe_ws_outbound_overflow_cross_tests = (
	options: WsOutboundOverflowCrossTestOptions
): void => {
	const { setup_test, capabilities, base_url, ws_path, rpc_path } = options;

	/** A daemon-token socket the backend has admitted — the one that floods itself. */
	const open_flooder = (fixture: TestFixture): Promise<WsClient> =>
		create_admitted_ws_transport({
			base_url,
			ws_path,
			cookies: [],
			origin: null,
			headers: fixture.create_daemon_token_headers(),
			default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
		});

	/** A session socket that answers nothing itself, and can stop reading. */
	const open_pinger = (fixture: TestFixture): Promise<RawWsClient> => {
		const url = new URL(base_url);
		return connect_raw_ws({
			hostname: url.hostname,
			port: url.port ? Number(url.port) : 80,
			path: ws_path,
			headers: { Cookie: to_session_cookie(fixture), Origin: options.origin ?? base_url }
		});
	};

	/** The `index` of every flood notification `client` received, in arrival order. */
	const flood_indices = (client: WsClient): Array<number> =>
		client.messages
			.filter(is_notification(FLOOD_NOTIFICATION_METHOD))
			.map((msg) => (msg as JsonrpcNotificationFrame<{ index: number }>).params.index);

	const assert_open_and_answering = async (
		client: WsClient,
		id: string,
		message: string
	): Promise<void> => {
		assert.deepStrictEqual(await client.request(HEARTBEAT_METHOD, {}, { id }), {}, message);
		assert.strictEqual(client.close_code, null, message);
	};

	describe('websocket outbound overflow parity', () => {
		test_if(
			requires(capabilities, ['ws']),
			'a burst within the budget arrives in order, ahead of its response',
			async () => {
				const fixture = await setup_test();
				const client = await open_flooder(fixture);
				try {
					const result = await client.request(FLOOD_METHOD, FITS, { id: 'fits' });
					assert.deepStrictEqual(result, { queued: FITS.count });
					assert.deepStrictEqual(flood_indices(client), [0, 1, 2]);
					const frames = client.messages.filter(
						is_notification(FLOOD_NOTIFICATION_METHOD)
					) as Array<JsonrpcNotificationFrame<{ index: number; payload: string }>>;
					for (const frame of frames) {
						assert.strictEqual(frame.params.payload, 'x'.repeat(FITS.size));
					}
					// the whole burst is ahead of the response
					const response_at = client.messages.findIndex(is_response_for('fits'));
					const last_flood_at = client.messages.lastIndexOf(frames.at(-1));
					assert.ok(last_flood_at < response_at, 'the burst precedes its response');
					await assert_open_and_answering(client, 'after_fits', 'the socket stays open');
				} finally {
					await client.close().catch(() => {});
				}
			}
		);

		test_if(
			requires(capabilities, ['ws']),
			'a multi-megabyte burst within the budget arrives whole and in order, the response last',
			async () => {
				const fixture = await setup_test();
				const client = await open_flooder(fixture);
				try {
					const result = await client.request(FLOOD_METHOD, LARGE_FITS, {
						id: 'large_fits',
						timeout_ms: LARGE_BURST_TIMEOUT_MS
					});
					assert.deepStrictEqual(result, { queued: LARGE_FITS.count });
					assert.deepStrictEqual(flood_indices(client), [0, 1, 2]);
					const frames = client.messages.filter(
						is_notification(FLOOD_NOTIFICATION_METHOD)
					) as Array<JsonrpcNotificationFrame<{ index: number; payload: string }>>;
					const payload = 'x'.repeat(LARGE_FITS.size);
					for (const frame of frames) {
						// compared by length first: a mismatch would otherwise print a mebibyte
						assert.strictEqual(frame.params.payload.length, LARGE_FITS.size);
						assert.ok(frame.params.payload === payload, 'the payload arrived intact');
					}
					// nothing follows the response: the whole burst is ahead of it
					const response_at = client.messages.findIndex(is_response_for('large_fits'));
					const last_flood_at = client.messages.lastIndexOf(frames.at(-1));
					assert.ok(last_flood_at < response_at, 'the burst precedes its response');
					assert.strictEqual(client.close_code, null, 'a burst within the budget closes nothing');
					await assert_open_and_answering(client, 'after_large_fits', 'the socket stays open');
				} finally {
					await client.close().catch(() => {});
				}
			}
		);

		test_if(
			requires(capabilities, ['ws']),
			'a burst past the budget closes the socket with WS_CLOSE_OUTBOUND_OVERFLOW and no response',
			async () => {
				const fixture = await setup_test();
				// a second connection on the same account (the keeper's session)
				const bystander = await open_session_ws(options, fixture, {
					admitted: true,
					default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
				});
				const client = await open_flooder(fixture);
				try {
					await client.send(create_jsonrpc_request(FLOOD_METHOD, OVERFLOWS, 'overflows'));
					const closed = await client.wait_for_close(CLOSE_TIMEOUT_MS);
					assert.ok(closed, 'the flooded socket did not close');
					assert.strictEqual(client.close_code, WS_CLOSE_OUTBOUND_OVERFLOW);
					assert.strictEqual(client.close_reason, WS_CLOSE_OUTBOUND_OVERFLOW_REASON);

					// the response of the request whose handler overflowed is not sent
					assert.strictEqual(
						client.messages.some(is_response_for('overflows')),
						false,
						'no response may follow an overflow'
					);
					// frames accepted before the overflow may or may not arrive; any
					// that do are a contiguous prefix of the burst, and never all of it
					const indices = flood_indices(client);
					assert.ok(indices.length < OVERFLOWS.count, `${indices.length} flood frames arrived`);
					assert.deepStrictEqual(
						indices,
						indices.map((_, i) => i),
						'the flood frames that arrived are a contiguous prefix from index 0'
					);

					// the account's other connection kept working through it
					await assert_open_and_answering(
						bystander,
						'bystander',
						"another connection on the account is untouched by the first one's overflow"
					);

					// not a revocation: the daemon token still upgrades
					const again = await open_flooder(fixture);
					await again.close();
				} finally {
					await Promise.all([client.close().catch(() => {}), bystander.close().catch(() => {})]);
				}
			}
		);

		test_if(
			requires(capabilities, ['ws']),
			'a burst past the flood action size limit is refused, and the socket stays open',
			async () => {
				const fixture = await setup_test();
				const client = await open_flooder(fixture);
				try {
					await client.send(create_jsonrpc_request(FLOOD_METHOD, REFUSED, 'refused'));
					const frame = await client.wait_for<Partial<JsonrpcErrorResponseFrame>>(
						is_response_for('refused')
					);
					assert.ok(frame.error, 'expected invalid_params but the call succeeded');
					assert.strictEqual(frame.error.code, INVALID_PARAMS);
					assert.deepStrictEqual(flood_indices(client), [], 'a refused burst queues nothing');
					await assert_open_and_answering(client, 'after_refused', 'the socket stays open');
				} finally {
					await client.close().catch(() => {});
				}
			}
		);

		test_if(
			requires(capabilities, ['ws']),
			'a burst of pings from a client that reads is answered whole and in order',
			async () => {
				const client = await open_pinger(await setup_test());
				try {
					const payloads = Array.from({ length: READ_PINGS }, (_, i) => `ping ${i}`);
					client.send_pings(payloads);
					client.send_text(
						JSON.stringify(create_jsonrpc_request(HEARTBEAT_METHOD, {}, 'after_pings'))
					);
					const response = await client.wait_for(
						(frame) => frame.opcode === RAW_WS_OPCODE_TEXT,
						WS_CROSS_PROCESS_TIMEOUT_MS
					);
					assert.deepStrictEqual(JSON.parse(response.payload.toString('utf-8')), {
						jsonrpc: '2.0',
						id: 'after_pings',
						result: {}
					});
					assert.deepStrictEqual(
						client.frames
							.filter((frame) => frame.opcode === RAW_WS_OPCODE_PONG)
							.map((frame) => frame.payload.toString('utf-8')),
						payloads
					);
					assert.ok(!client.frames.some(is_raw_ws_close), 'the socket stays open');
				} finally {
					client.destroy();
				}
			}
		);

		test_if(
			requires(capabilities, ['ws', 'ws_unread_ping_cut']),
			'a client that pings and reads nothing is dropped',
			async () => {
				const client = await open_pinger(await setup_test());
				try {
					let dropped = false;
					void client.closed.then(() => {
						dropped = true;
					});
					client.stop_reading();
					const mebibyte = Array.from({ length: PINGS_PER_MIB }, () =>
						'x'.repeat(PING_PAYLOAD_BYTES)
					);
					for (let i = 0; i < UNREAD_PINGS_MIB; i++) client.send_pings(mebibyte);
					const deadline = performance.now() + UNREAD_PINGS_TIMEOUT_MS;
					while (performance.now() < deadline) {
						await Promise.race([client.closed, wait(1000 / UNREAD_PINGS_MIB_PER_SECOND)]);
						if (dropped) break;
						client.send_pings(mebibyte);
					}
					assert.ok(dropped, `still connected after ${UNREAD_PINGS_TIMEOUT_MS}ms of unread pongs`);
				} finally {
					client.destroy();
				}
			}
		);

		test_if(
			rpc_path !== undefined,
			'over HTTP the flood action refuses with invalid_params, reason no_connection',
			async () => {
				const fixture = await setup_test();
				const res = await cross_rpc_call(
					fixture.fresh_transport({ origin: null }),
					rpc_path!,
					FLOOD_METHOD,
					FITS,
					fixture.create_daemon_token_headers()
				);
				assert.strictEqual(res.ok, false, 'expected a refusal over HTTP');
				assert.strictEqual(res.error?.code, INVALID_PARAMS);
				assert.strictEqual(
					(res.error?.data as { reason?: unknown } | undefined)?.reason,
					REASON_NO_CONNECTION
				);
			}
		);

		test_if(
			rpc_path !== undefined,
			'over HTTP a flood call at each limit is refused for no connection, one past it for its params',
			async () => {
				const fixture = await setup_test();
				const transport = fixture.fresh_transport({ origin: null });
				// the hand-factored case is only "one byte past" for this limit
				assert.strictEqual(
					FLOOD_ONE_BYTE_PAST_TOTAL.count * FLOOD_ONE_BYTE_PAST_TOTAL.size,
					FLOOD_MAX_TOTAL_BYTES + 1
				);
				for (const { name, params, within } of FLOOD_LIMIT_CASES) {
					const res = await cross_rpc_call(
						transport,
						rpc_path!,
						FLOOD_METHOD,
						params,
						fixture.create_daemon_token_headers()
					);
					assert.strictEqual(res.ok, false, `${name}: expected a refusal over HTTP`);
					assert.strictEqual(res.error?.code, INVALID_PARAMS, name);
					// within the limits the call gets as far as the connection check;
					// past one it is refused before that, with no reason
					assert.strictEqual(
						(res.error?.data as { reason?: unknown } | undefined)?.reason,
						within ? REASON_NO_CONNECTION : undefined,
						`${name}: ${JSON.stringify(params)}`
					);
				}
			}
		);

		test_if(
			rpc_path !== undefined,
			'over HTTP a flood count spelled as a float is the integer it spells, a fraction refused',
			async () => {
				const fixture = await setup_test();
				const transport = fixture.fresh_transport({ origin: null });
				for (const { params_json, within } of FLOOD_SPELLING_CASES) {
					const res = await transport(rpc_path!, {
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							...fixture.create_daemon_token_headers()
						},
						body: create_rpc_request_text(FLOOD_METHOD, params_json)
					});
					const body = (await res.json()) as Partial<JsonrpcErrorResponseFrame>;
					assert.ok(body.error, `${params_json}: expected a refusal over HTTP`);
					assert.strictEqual(body.error.code, INVALID_PARAMS, params_json);
					assert.strictEqual(
						(body.error.data as { reason?: unknown } | undefined)?.reason,
						within ? REASON_NO_CONNECTION : undefined,
						params_json
					);
				}
			}
		);
	});
};
