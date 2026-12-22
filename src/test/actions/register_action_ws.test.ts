/**
 * Tests for register_action_ws — WebSocket JSON-RPC dispatch.
 *
 * Exercises envelope parsing, batch rejection, per-action auth, input
 * validation, handler dispatch, DEV output validation, socket-scoped notify,
 * per-socket signal, registry bookkeeping, the message size cap, and the
 * per-account connection cap. The socket's lifecycle, the receive timeout, the
 * rate limit, and the inbound bounds each have a `register_action_ws.*.test.ts`
 * file. The harness is `register_action_ws_test_helpers.ts`.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { Hono } from 'hono';
import { literal, object, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { create_uuid } from '#lib/primitive_schemas.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import { register_action_ws } from '#lib/actions/register_action_ws.ts';
import {
	noop_notification_sender,
	type NotificationSender
} from '#lib/actions/notification_sender.ts';
import { create_jsonrpc_notification } from '#lib/http/jsonrpc_helpers.ts';
import {
	WS_SHUTTING_DOWN_MESSAGE,
	type SocketCloseContext,
	type SocketOpenContext
} from '#lib/actions/ws_socket_session.ts';
import type { ActionContext } from '#lib/actions/action_types.ts';
import type { ActionSpecUnion, RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import {
	ConnectionRegistry,
	DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT
} from '#lib/actions/connection_registry.ts';
import {
	DEFAULT_WS_MAX_MESSAGE_BYTES,
	WS_CLOSE_CONNECTION_LIMIT,
	WS_CLOSE_CONNECTION_LIMIT_REASON,
	WS_CLOSE_MESSAGE_TOO_BIG
} from '#lib/actions/transports.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';
import { to_ws_actions } from '#lib/actions/protocol.ts';
import { all_role_grant_offer_action_specs } from '#lib/auth/role_grant_offer_action_specs.ts';
import { role_grant_offer_notification_actions } from '#lib/auth/role_grant_offer_notifications.ts';
import { ERROR_INSUFFICIENT_PERMISSIONS, ERROR_PARAMS_PROTO_KEY } from '#lib/http/error_schemas.ts';
import { create_request_tracker, type EffectErrorContext } from '#lib/http/pending_effects.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import { create_realtime_closer } from '#lib/actions/connection_closer.ts';
import {
	create_fake_hono_context,
	create_fake_ws,
	create_stub_upgrade,
	create_ws_test_harness,
	dispatch_ws_message,
	type FakeWs
} from '#lib/testing/ws_round_trip.ts';

import {
	ForeignRpcError,
	SecondCopyThrownJsonrpcError
} from '../http/thrown_jsonrpc_error_helpers.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import {
	echo_spec,
	no_input_spec,
	build_harness,
	parse_json
} from './register_action_ws_test_helpers.ts';

const log = new Logger('test', { level: 'off' });

describe('register_action_ws', () => {
	test('a message arriving once its request tracker is closed is refused, never dispatched', async () => {
		let calls = 0;
		const request_tracker = create_request_tracker();
		const h = await build_harness({
			handlers: {
				echo: (input) => {
					calls++;
					return { value: (input as { value: string }).value };
				}
			},
			request_tracker
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'a' } });
		assert.strictEqual(calls, 1);

		request_tracker.close();
		await h.on_message({ jsonrpc: '2.0', id: 2, method: 'echo', params: { value: 'b' } });
		assert.strictEqual(calls, 1, 'dispatched after the tracker closed');
		assert.deepStrictEqual(parse_json(h.fake.sends.at(-1)!), {
			jsonrpc: '2.0',
			id: 2,
			error: { code: JSONRPC_ERROR_CODES.service_unavailable, message: WS_SHUTTING_DOWN_MESSAGE }
		});
		assert.strictEqual(request_tracker.inflight_count(), 0);
	});

	test('dispatches a valid request and returns the handler output', async () => {
		const h = await build_harness({
			handlers: {
				echo: (input) => ({ value: `hi ${(input as { value: string }).value}` })
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'world' } });

		assert.strictEqual(h.fake.sends.length, 1);
		const res = parse_json(h.fake.sends[0]!);
		assert.deepStrictEqual(res, { jsonrpc: '2.0', id: 1, result: { value: 'hi world' } });
	});

	test('handler receives request_id, notify, and signal on ctx', async () => {
		const captured: { ctx: ActionContext | null } = { ctx: null };
		const h = await build_harness({
			handlers: {
				echo: (input, ctx) => {
					captured.ctx = ctx;
					return { value: (input as { value: string }).value };
				}
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 'req-abc', method: 'echo', params: { value: 'x' } });

		assert.ok(captured.ctx);
		assert.strictEqual(captured.ctx.request_id, 'req-abc');
		assert.strictEqual(typeof captured.ctx.notify, 'function');
		assert.ok(captured.ctx.signal instanceof AbortSignal);
	});

	test('ctx.notify routes a JSON-RPC notification to the originating socket', async () => {
		const h = await build_harness({
			handlers: {
				echo: (_input, ctx) => {
					ctx.notify('progress', { n: 1 });
					ctx.notify('progress', { n: 2 });
					return { value: 'ok' };
				}
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } });

		assert.strictEqual(h.fake.sends.length, 3);
		const n1 = parse_json(h.fake.sends[0]!);
		const n2 = parse_json(h.fake.sends[1]!);
		const res = parse_json(h.fake.sends[2]!);
		assert.deepStrictEqual(n1, { jsonrpc: '2.0', method: 'progress', params: { n: 1 } });
		assert.deepStrictEqual(n2, { jsonrpc: '2.0', method: 'progress', params: { n: 2 } });
		assert.strictEqual(res.id, 1);
	});

	test('ctx.connection_id is stable across messages and matches on_socket_open', async () => {
		const captured: { open_id: string | null; handler_ids: Array<string> } = {
			open_id: null,
			handler_ids: []
		};
		const h = await build_harness({
			on_socket_open: (ctx) => {
				captured.open_id = ctx.connection_id;
			},
			handlers: {
				echo: (_input, ctx) => {
					// connection_id is optional on ActionContext (HTTP handlers see
					// undefined). On WS it is always populated.
					captured.handler_ids.push(ctx.connection_id!);
					return { value: 'ok' };
				}
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } });
		await h.on_message({ jsonrpc: '2.0', id: 2, method: 'echo', params: { value: 'y' } });

		assert.ok(captured.open_id);
		assert.strictEqual(captured.handler_ids.length, 2);
		assert.strictEqual(captured.handler_ids[0], captured.open_id);
		assert.strictEqual(captured.handler_ids[1], captured.open_id);
	});

	test('ctx.signal fires when the socket is closed', async () => {
		const captured: { signal: AbortSignal | null } = { signal: null };
		const h = await build_harness({
			handlers: {
				echo: (input, ctx) => {
					captured.signal = ctx.signal;
					return { value: (input as { value: string }).value };
				}
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } });
		assert.ok(captured.signal);
		assert.strictEqual(captured.signal.aborted, false);

		await h.on_close();
		assert.strictEqual(captured.signal.aborted, true);
	});

	test('rejects batch JSON-RPC with invalid_request', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message([{ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } }]);

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, null);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
		// `invalid_request(data)` puts the batch-reason string in `data`, not `message`.
		assert.match(String(res.error.data), /batch/i);
	});

	test('parse error on malformed JSON', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		const event = new MessageEvent('message', { data: '{not json' });
		// drive onMessage directly with bad data
		const stub = create_stub_upgrade();
		const stub_db = create_stub_db();
		register_action_ws({
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget(),
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/ws',
			connection_closer: null,
			request_tracker: null,
			app: new Hono(),
			upgradeWebSocket: stub.upgradeWebSocket,
			allowed_origins: [],
			actions: [{ spec: echo_spec, handler: () => ({ value: 'x' }) }],
			db: stub_db,
			receive_timeout: null,
			log
		});
		const events = await stub.get_create_events()(
			create_fake_hono_context({ credential_type: 'session' })
		);
		const fake = create_fake_ws();
		events.onOpen?.(new Event('open'), fake.ws);
		if (events.onMessage) await dispatch_ws_message(events.onMessage, event, fake.ws);

		const res = parse_json(fake.sends[0]!);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.parse_error);
	});

	test('a result that cannot be serialized answers internal_error, and the dispatch does not reject', async () => {
		expect_logged_error(
			'action result is not serializable: echo TypeError: Do not know how to serialize a BigInt'
		);
		// the BigInt fails the DEV output check before it fails serialization
		expect_logged_error('action output schema mismatch: echo');
		// the adapter does not await `onMessage`, so a rejection here would be unhandled
		const h = await build_harness({ handlers: { echo: () => ({ value: 1n }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 7, method: 'echo', params: { value: 'x' } });
		assert.strictEqual(h.fake.sends.length, 1);
		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, 7);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.internal_error);
	});

	// The protocol is text frames: a binary one is ignored, unanswered and the
	// socket left open, as on the Rust spine — even one whose bytes are a valid
	// request, which a runtime that stringifies binary data would dispatch.
	test('a binary frame is ignored, even one holding a valid request', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		const bytes = new TextEncoder().encode(
			JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } })
		);
		await h.on_message(bytes.buffer);
		assert.strictEqual(h.fake.sends.length, 0);
		assert.strictEqual(h.fake.closes.length, 0);
		// still serving text frames
		await h.on_message({ jsonrpc: '2.0', id: 2, method: 'echo', params: { value: 'x' } });
		assert.strictEqual(h.fake.sends.length, 1);
	});

	test('silently drops JSON-RPC notifications (method + no id)', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', method: 'echo', params: { value: 'x' } });
		assert.strictEqual(h.fake.sends.length, 0);
	});

	// Envelope version — a frame that does not carry `jsonrpc: '2.0'` is
	// answered, not dropped. The Rust twin's `classify` checks the version
	// first (version → id → method → params), so a versionless or 1.0 frame
	// that would otherwise read as a notification is `invalid_request` there.
	test('a frame without jsonrpc: 2.0 returns invalid_request, not a silent drop', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ method: 'echo', params: { value: 'x' } });
		await h.on_message({ jsonrpc: '1.0', method: 'echo', params: { value: 'x' } });

		assert.strictEqual(h.fake.sends.length, 2);
		for (const sent of h.fake.sends) {
			const res = parse_json(sent);
			assert.strictEqual(res.id, null);
			assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
		}
	});

	test('a versionless frame with a usable id echoes it', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '1.0', id: 4, method: 'echo', params: { value: 'x' } });

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, 4);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	test('a non-object frame is invalid_request with id: null', async () => {
		// A scalar frame carries no id to echo — reading it as its own id
		// would answer `id: 5` to the frame `5`, where the Rust `classify`
		// answers `id: null`.
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message(5);
		// A raw string is passed through to the socket verbatim, so this is
		// the JSON document `"echo"` — a string body, not a frame.
		await h.on_message('"echo"');

		assert.strictEqual(h.fake.sends.length, 2);
		for (const sent of h.fake.sends) {
			const res = parse_json(sent);
			assert.strictEqual(res.id, null);
			assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
		}
	});

	test('invalid envelope (not request, not notification) returns invalid_request', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1 }); // missing method

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	// Peer-response demux shape — the twin's `classify` routes a frame to
	// its response arm only in the no-`method` branch, and only for a
	// string/number id carrying exactly one of `result` / `error`. A looser
	// demux swallows these hybrids, answering nothing where Rust answers.
	test('a frame with method + result dispatches — it is a request, not a peer response', async () => {
		const h = await build_harness({
			handlers: {
				echo: (input) => ({ value: `hi ${(input as { value: string }).value}` })
			}
		});
		await h.on_open();
		await h.on_message({
			jsonrpc: '2.0',
			id: 1,
			method: 'echo',
			params: { value: 'world' },
			result: {}
		});

		assert.strictEqual(h.fake.sends.length, 1);
		const res = parse_json(h.fake.sends[0]!);
		assert.deepStrictEqual(res, { jsonrpc: '2.0', id: 1, result: { value: 'hi world' } });
	});

	test('a frame carrying both result and error → invalid_request with the id echoed', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, result: 1, error: { code: -1, message: 'x' } });

		assert.strictEqual(h.fake.sends.length, 1);
		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, 1);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	test('a response-shaped frame with a boolean id → invalid_request with id: null', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: true, result: 1 });

		assert.strictEqual(h.fake.sends.length, 1);
		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, null);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	// Non-string `method` — the twin reads `method` through
	// `Value::as_str`, so a present-but-non-string `method` counts as
	// absent and the frame takes the no-`method` branch of `classify`.
	// The three cases below pin each arm of that branch.
	test('a non-string method with a response shape demuxes as a peer response', async () => {
		// Rust: `Classified::Response` → no pending request matches the id →
		// dropped and audited, no frame. Reading `method: 123` as a request
		// would answer `invalid_request` where the twin answers nothing.
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 123, result: {} });

		assert.strictEqual(h.fake.sends.length, 0);
	});

	test('a null method with an error shape demuxes as a peer response', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: null, error: { code: -1, message: 'x' } });

		assert.strictEqual(h.fake.sends.length, 0);
	});

	test('a non-string method with no id → invalid_request, not a silent notification', async () => {
		// No id and neither `result` nor `error`, so the twin's no-`method`
		// branch falls to `Classified::Invalid` with `id: null`.
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', method: 123 });

		assert.strictEqual(h.fake.sends.length, 1);
		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, null);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	// Envelope validation — the WS path runs the same `JsonrpcRequest`
	// schema the HTTP POST path does, so a malformed envelope answers
	// `invalid_request` on both transports rather than reaching the
	// dispatcher and surfacing as `invalid_params`.
	test('params: null → invalid_request with the id echoed', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 7, method: 'echo', params: null });

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, 7);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	test('array params → invalid_request (not invalid_params)', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 8, method: 'echo', params: [1, 2] });

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, 8);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
	});

	test('a non-string, non-number id → invalid_request with id: null', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: null, method: 'echo', params: { value: 'x' } });
		await h.on_message({ jsonrpc: '2.0', id: true, method: 'echo', params: { value: 'x' } });

		for (const sent of h.fake.sends) {
			const res = parse_json(sent);
			assert.strictEqual(res.id, null);
			assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_request);
		}
		assert.strictEqual(h.fake.sends.length, 2);
	});

	test('absent params dispatches (the empty-body convention)', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 9, method: 'echo' });

		const res = parse_json(h.fake.sends[0]!);
		// Reaches the dispatcher — `echo` requires `value`, so it is the
		// input schema (not the envelope) that answers.
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
	});

	test('an empty params object dispatches', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 10, method: 'echo', params: {} });

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
	});

	test('a void input answers absent params and {} alike, and refuses a declared key', async () => {
		// the published socket client sends `{}` for a parameterless call — a
		// `void`-input method must read it as the no-arg call over WS too
		const void_spec: RequestResponseActionSpec = {
			...no_input_spec,
			method: 'void_ping',
			input: fuz_void,
			output: object({ ok: literal(true) })
		};
		const received: Array<unknown> = [];
		const h = await build_harness({
			handlers: {},
			actions: [
				{
					spec: void_spec,
					handler: (input) => {
						received.push(input);
						return { ok: true };
					}
				}
			]
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'void_ping' });
		await h.on_message({ jsonrpc: '2.0', id: 2, method: 'void_ping', params: {} });
		await h.on_message({ jsonrpc: '2.0', id: 3, method: 'void_ping', params: { nope: 1 } });

		const [absent, empty, declared] = h.fake.sends.map(parse_json);
		assert.deepStrictEqual(absent.result, { ok: true });
		assert.deepStrictEqual(empty.result, { ok: true });
		assert.strictEqual(declared.error.code, JSONRPC_ERROR_CODES.invalid_params);
		assert.deepStrictEqual(received, [undefined, undefined]);
	});

	test('an own __proto__ params key is refused on a void and a strict input', async () => {
		// the frame is handed on as parsed, so the key reaches the input schema
		// as the Rust twin sees it — a rebuilt copy dropped it, reading
		// `{"__proto__": …}` as `{}`
		const void_spec: RequestResponseActionSpec = {
			...no_input_spec,
			method: 'void_ping',
			input: fuz_void,
			output: object({ ok: literal(true) })
		};
		const received: Array<unknown> = [];
		const record = (input: unknown) => {
			received.push(input);
			return { ok: true, value: 'x' };
		};
		const h = await build_harness({
			handlers: {},
			actions: [
				{ spec: void_spec, handler: record },
				{ spec: echo_spec, handler: record }
			]
		});
		await h.on_open();
		await h.on_message(
			'{"jsonrpc":"2.0","id":1,"method":"void_ping","params":{"__proto__":{"x":1}}}'
		);
		await h.on_message(
			'{"jsonrpc":"2.0","id":2,"method":"echo","params":{"value":"x","__proto__":{"x":1}}}'
		);

		const [void_res, strict_res] = h.fake.sends.map(parse_json);
		assert.strictEqual(void_res.error?.code, JSONRPC_ERROR_CODES.invalid_params);
		assert.strictEqual(strict_res.error?.code, JSONRPC_ERROR_CODES.invalid_params);
		assert.deepStrictEqual(void_res.error?.data, { reason: ERROR_PARAMS_PROTO_KEY });
		assert.deepStrictEqual(strict_res.error?.data, { reason: ERROR_PARAMS_PROTO_KEY });
		assert.deepStrictEqual(received, []);
	});

	test('a cancel notification with junk params silently no-ops', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		// The notification / cancel block runs before envelope validation, so
		// this is dropped rather than answered.
		await h.on_message({ jsonrpc: '2.0', method: 'cancel', params: [1, 2] });
		await h.on_message({ jsonrpc: '2.0', method: 'cancel', params: null });
		assert.strictEqual(h.fake.sends.length, 0);
	});

	test('method_not_found for unknown method', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'missing' });

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, 1);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.method_not_found);
	});

	test('method_not_found when handler is missing for a registered spec', async () => {
		// spec exists (echo) but no handler wired
		const h = await build_harness({ handlers: {} });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } });

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.method_not_found);
	});

	test('a role_grant_offer notification the WS set carries is method_not_found inbound', async () => {
		// `to_ws_actions` appends the notifications, handler-less, to an RPC list
		// carrying the role_grant_offer actions: on the surface, never dispatched
		const actions = to_ws_actions(
			all_role_grant_offer_action_specs.map((spec) => ({ spec, handler: () => null }))
		);
		const notifications = role_grant_offer_notification_actions.filter((a) => actions.includes(a));
		assert.strictEqual(notifications.length, role_grant_offer_notification_actions.length);
		const h = await build_harness({ handlers: {}, actions });
		await h.on_open();
		let id = 0;
		for (const { spec } of notifications) {
			await h.on_message({ jsonrpc: '2.0', id: ++id, method: spec.method, params: {} });
			// and as a notification, silenced as every inbound notification but `cancel` is
			await h.on_message({ jsonrpc: '2.0', method: spec.method, params: {} });
		}
		const answers = h.fake.sends.map(parse_json);
		assert.deepStrictEqual(
			answers.map((res) => [res.id, res.error?.code]),
			notifications.map((_, i) => [i + 1, JSONRPC_ERROR_CODES.method_not_found])
		);
	});

	test('keeper action rejected without daemon_token + keeper role', async () => {
		const h = await build_harness({
			handlers: { keeper_only: () => null },
			credential_type: 'session',
			role: 'keeper'
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'keeper_only', params: {} });

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.forbidden);
	});

	test('keeper action allowed with daemon_token + keeper role', async () => {
		const h = await build_harness({
			handlers: { keeper_only: () => null },
			credential_type: 'daemon_token',
			role: 'keeper'
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'keeper_only', params: {} });

		const res = parse_json(h.fake.sends[0]!);
		assert.ok(!res.error, `unexpected error: ${JSON.stringify(res.error)}`);
		assert.strictEqual(res.result, null);
	});

	test('role-based auth allowed when request_context has the required role', async () => {
		const h = await build_harness({
			handlers: { role_only: () => null },
			role: 'admin'
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'role_only', params: {} });

		const res = parse_json(h.fake.sends[0]!);
		assert.ok(!res.error, `unexpected error: ${JSON.stringify(res.error)}`);
		assert.strictEqual(res.result, null);
	});

	test('role-based auth rejected when request_context lacks the required role', async () => {
		const h = await build_harness({
			handlers: { role_only: () => null }
			// no role — default RequestContext has no role_grants
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'role_only', params: {} });

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.forbidden);
		assert.strictEqual(res.error.message, 'forbidden');
		assert.deepEqual(res.error.data, {
			reason: ERROR_INSUFFICIENT_PERMISSIONS,
			required_roles: ['admin']
		});
	});

	test('invalid params return invalid_params with issues', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 42 } });

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.invalid_params);
		assert.ok(Array.isArray(res.error.data?.issues));
	});

	test('handler throws → JSON-RPC error response with same id', async () => {
		expect_logged_error('unhandled action handler error: echo Error: boom');
		const h = await build_harness({
			handlers: {
				echo: () => {
					throw new Error('boom');
				}
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 77, method: 'echo', params: { value: 'x' } });

		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, 77);
		assert.ok(res.error);
	});

	test('a foreign error class carrying a JSON-RPC code answers internal_error, its data dropped', async () => {
		expect_logged_error('unhandled action handler error: echo Error: bad');
		const h = await build_harness({
			handlers: {
				echo: () => {
					throw new ForeignRpcError(JSONRPC_ERROR_CODES.invalid_params, 'bad', {
						secret: 'hunter2'
					});
				}
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 78, method: 'echo', params: { value: 'x' } });

		assert.notInclude(String(h.fake.sends[0]), 'hunter2');
		const res = parse_json(h.fake.sends[0]!);
		assert.strictEqual(res.id, 78);
		assert.strictEqual(res.error.code, JSONRPC_ERROR_CODES.internal_error);
		assert.isUndefined(res.error.data);
	});

	test('a ThrownJsonrpcError from a second fuz_app copy keeps its code and data', async () => {
		const h = await build_harness({
			handlers: {
				echo: () => {
					throw new SecondCopyThrownJsonrpcError(JSONRPC_ERROR_CODES.conflict, 'taken', {
						reason: 'name_taken'
					});
				}
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 79, method: 'echo', params: { value: 'x' } });

		const res = parse_json(h.fake.sends[0]!);
		assert.deepStrictEqual(res.error, {
			code: JSONRPC_ERROR_CODES.conflict,
			message: 'taken',
			data: { reason: 'name_taken' }
		});
	});

	test('handler receives unified ActionContext (auth + db + connection_id + signal)', async () => {
		// Domain deps flow via factory closures, not per-message context
		// extension.
		interface Captured {
			request_id: unknown;
			account_id: unknown;
			connection_id: unknown;
		}
		const captured: { value: Captured | null } = { value: null };
		const h = await build_harness({
			handlers: {
				echo: (input, ctx) => {
					captured.value = {
						request_id: ctx.request_id,
						account_id: ctx.auth?.account.id,
						connection_id: ctx.connection_id
					};
					return { value: (input as { value: string }).value };
				}
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 'r1', method: 'echo', params: { value: 'x' } });

		assert.ok(captured.value);
		assert.strictEqual(captured.value.request_id, 'r1');
		assert.ok(captured.value.account_id, 'auth.account.id should be populated');
		assert.ok(captured.value.connection_id, 'connection_id should be set on WS handlers');
	});

	test("a handler sends through the endpoint's notification sender, not its own registry", async () => {
		// the dispatcher hands every handler the sender it was given — the
		// backend's, which reaches every registry — so a WS action notifies
		// sockets beyond its endpoint's
		const sent: Array<{ account_id: string; method: string }> = [];
		const notification_sender: NotificationSender = {
			send_to_account: (account_id, message) => {
				sent.push({ account_id, method: message.method });
				return 1;
			}
		};
		const target = create_uuid();
		const h = await build_harness({
			notification_sender,
			handlers: {
				echo: (input, ctx) => {
					ctx.notification_sender.send_to_account(target, create_jsonrpc_notification('poked', {}));
					return { value: (input as { value: string }).value };
				}
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 'r1', method: 'echo', params: { value: 'x' } });

		assert.deepStrictEqual(sent, [{ account_id: target, method: 'poked' }]);
		const pushed = h.fake.sends.map((frame) => JSON.parse(frame)).filter((f) => 'method' in f);
		assert.deepStrictEqual(pushed, [], "nothing went to the socket's own registry");
	});

	test('registry tracks connections on open and removes on close', async () => {
		const h = await build_harness({ handlers: { echo: () => ({ value: 'x' }) } });
		assert.strictEqual(h.registry.connection_count() > 0, false);
		await h.on_open();
		assert.strictEqual(h.registry.connection_count() > 0, true);
		await h.on_close();
		assert.strictEqual(h.registry.connection_count() > 0, false);
	});

	test('close removes the connection when the adapter hands onClose its own WSContext', async () => {
		// `@hono/bun` builds a `WSContext` per event, so the one `onClose` gets is
		// not the one `onOpen` registered
		const stub = create_stub_upgrade();
		const { registry } = register_action_ws({
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget(),
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/ws',
			connection_closer: null,
			request_tracker: null,
			app: new Hono(),
			upgradeWebSocket: stub.upgradeWebSocket,
			allowed_origins: [],
			actions: [{ spec: echo_spec, handler: () => ({ value: 'x' }) }],
			db: create_stub_db(),
			receive_timeout: null,
			log
		});
		const events = await stub.get_create_events()(
			create_fake_hono_context({ credential_type: 'session' })
		);
		await (events.onOpen?.(new Event('open'), create_fake_ws().ws) as Promise<void> | void);
		assert.strictEqual(registry.connection_count(), 1);

		await (events.onClose?.(new CloseEvent('close'), create_fake_ws().ws) as Promise<void> | void);
		assert.strictEqual(registry.connection_count(), 0);
	});

	test('returns the supplied registry when provided', async () => {
		const supplied = new ConnectionRegistry();
		const stub = create_stub_upgrade();
		const stub_db = create_stub_db();
		const result = register_action_ws({
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget(),
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/ws',
			connection_closer: null,
			request_tracker: null,
			app: new Hono(),
			upgradeWebSocket: stub.upgradeWebSocket,
			allowed_origins: [],
			actions: [{ spec: echo_spec, handler: () => ({ value: 'x' }) }],
			db: stub_db,
			registry: supplied,
			receive_timeout: null,
			log
		});
		assert.strictEqual(result.registry, supplied);
	});
});

describe('register_action_ws effect flush', () => {
	test('a rejected pending effect reaches on_effect_error after the reply', async () => {
		expect_logged_error('pending effect rejected: Error: effect failed');
		const timeline: Array<string> = [];
		const errors: Array<{ error: unknown; context: EffectErrorContext }> = [];
		const h = await build_harness({
			handlers: {
				echo: (_input, ctx) => {
					ctx.pending_effects.push(Promise.reject(new Error('effect failed')));
					return { value: 'ok' };
				}
			},
			on_effect_error: (error, context) => {
				timeline.push(`error after ${h.fake.sends.length} sends`);
				errors.push({ error, context });
			}
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } });

		assert.strictEqual(errors.length, 1);
		const { error, context } = errors[0]!;
		assert.ok(error instanceof Error);
		assert.strictEqual(error.message, 'effect failed');
		assert.deepStrictEqual(context, { transport: 'ws', method: 'echo', path: '/ws' });
		// the reply is sent before the frame's effects flush
		assert.deepStrictEqual(timeline, ['error after 1 sends']);
		assert.deepStrictEqual(parse_json(h.fake.sends[0]!), {
			jsonrpc: '2.0',
			id: 1,
			result: { value: 'ok' }
		});
	});
});

describe('register_action_ws max_message_bytes', () => {
	test('an oversized message closes the socket with 1009 before dispatch', async () => {
		let handled = false;
		const h = await build_harness({
			handlers: {
				echo: () => {
					handled = true;
					return { value: 'x' };
				}
			},
			max_message_bytes: 256
		});
		await h.on_open();
		await h.on_message({
			jsonrpc: '2.0',
			id: 1,
			method: 'echo',
			params: { value: '€'.repeat(100) } // under 256 characters, over 256 bytes
		});
		assert.ok(!handled);
		assert.strictEqual(h.fake.sends.length, 0, 'no per-message reply');
		assert.strictEqual(h.fake.closes.length, 1);
		assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_MESSAGE_TOO_BIG);
	});

	test('a message within the cap dispatches', async () => {
		const h = await build_harness({
			handlers: { echo: (input) => input },
			max_message_bytes: 256
		});
		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'small' } });
		assert.strictEqual(h.fake.closes.length, 0);
		assert.strictEqual(h.fake.sends.length, 1);
	});

	test('defaults to DEFAULT_WS_MAX_MESSAGE_BYTES', async () => {
		const h = await build_harness({ handlers: { echo: (input) => input } });
		await h.on_open();
		await h.on_message({
			jsonrpc: '2.0',
			id: 1,
			method: 'echo',
			params: { value: 'x'.repeat(DEFAULT_WS_MAX_MESSAGE_BYTES) }
		});
		assert.strictEqual(h.fake.closes[0]?.code, WS_CLOSE_MESSAGE_TOO_BIG);
	});
});

describe('register_action_ws max_connections_per_account', () => {
	/** Open one socket on the endpoint for the stub account; returns its fake + close driver. */
	const open_socket = async (
		stub: ReturnType<typeof create_stub_upgrade>
	): Promise<{ fake: FakeWs; on_close: () => Promise<void> }> => {
		const events = await stub.get_create_events()(
			create_fake_hono_context({ credential_type: 'session' })
		);
		const fake = create_fake_ws();
		await (events.onOpen?.(new Event('open'), fake.ws) as Promise<void> | void);
		return {
			fake,
			on_close: async () => {
				await (events.onClose?.(new CloseEvent('close'), fake.ws) as Promise<void> | void);
			}
		};
	};

	test('configures the created registry — past it the oldest socket closes with 4004', async () => {
		const stub = create_stub_upgrade();
		const closed: Array<SocketCloseContext> = [];
		const opened: Array<SocketOpenContext> = [];
		const { registry } = register_action_ws({
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget(),
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/ws',
			connection_closer: null,
			request_tracker: null,
			app: new Hono(),
			upgradeWebSocket: stub.upgradeWebSocket,
			allowed_origins: [],
			actions: [{ spec: echo_spec, handler: () => ({ value: 'x' }) }],
			db: create_stub_db(),
			max_connections_per_account: 1,
			on_socket_open: (ctx) => {
				opened.push(ctx);
			},
			on_socket_close: (ctx) => {
				closed.push(ctx);
			},
			receive_timeout: null,
			log
		});

		const first = await open_socket(stub);
		assert.deepStrictEqual(first.fake.closes, []);
		const second = await open_socket(stub);
		assert.deepStrictEqual(first.fake.closes, [
			{ code: WS_CLOSE_CONNECTION_LIMIT, reason: WS_CLOSE_CONNECTION_LIMIT_REASON }
		]);
		assert.deepStrictEqual(second.fake.closes, []);
		assert.strictEqual(registry.connection_count(), 1);
		// the evicted socket's handlers are cancelled at eviction, not when its
		// close handshake lands
		assert.strictEqual(opened[0]!.signal.aborted, true);

		// the adapter fires onClose for the evicted socket: its hook still runs,
		// with the identity captured at open, and the newer socket stays tracked
		await first.on_close();
		assert.strictEqual(closed.length, 1);
		assert.strictEqual(closed[0]!.connection_id, opened[0]!.connection_id);
		assert.strictEqual(closed[0]!.identity.account_id, 'acct-test');
		assert.strictEqual(opened[0]!.signal.aborted, true);
		assert.strictEqual(registry.connection_count(), 1);
		assert.strictEqual(opened[1]!.signal.aborted, false);

		await second.on_close();
		assert.strictEqual(closed.length, 2);
		assert.strictEqual(closed[1]!.connection_id, opened[1]!.connection_id);
		assert.strictEqual(registry.connection_count(), 0);
	});

	test('passes its logger to the created registry, which logs the eviction', async () => {
		const infos: Array<Array<unknown>> = [];
		const spy_log = new Logger('test', { level: 'off' });
		spy_log.info = (...args: Array<unknown>) => {
			infos.push(args);
		};
		const stub = create_stub_upgrade();
		register_action_ws({
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget(),
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/ws',
			connection_closer: null,
			request_tracker: null,
			app: new Hono(),
			upgradeWebSocket: stub.upgradeWebSocket,
			allowed_origins: [],
			actions: [{ spec: echo_spec, handler: () => ({ value: 'x' }) }],
			db: create_stub_db(),
			max_connections_per_account: 1,
			receive_timeout: null,
			log: spy_log
		});

		await open_socket(stub);
		assert.deepStrictEqual(infos, []);
		await open_socket(stub);
		assert.deepStrictEqual(infos, [
			['ws: connection cap closed oldest', { account_id: 'acct-test', closed: 1, max: 1 }]
		]);
	});

	test('through the harness: the evicted client sees the close, the rest keep dispatching', async () => {
		const harness = create_ws_test_harness({
			actions: [{ spec: echo_spec, handler: (input) => input }],
			registry: new ConnectionRegistry({ max_connections_per_account: 2 })
		});
		const account_id = create_uuid();
		const first = await harness.connect({ account_id });
		const second = await harness.connect({ account_id });
		// another account's socket takes no slot
		const other = await harness.connect();
		assert.strictEqual(first.close_code, null);
		assert.strictEqual(first.close_reason, null);

		const third = await harness.connect({ account_id });
		assert.ok(await first.wait_for_close());
		assert.strictEqual(first.close_code, WS_CLOSE_CONNECTION_LIMIT);
		assert.strictEqual(first.close_reason, WS_CLOSE_CONNECTION_LIMIT_REASON);
		await assert_rejects(() => first.send({ jsonrpc: '2.0', id: 1, method: 'echo' }));

		for (const client of [second, third, other]) {
			assert.strictEqual(client.close_code, null);
			assert.deepStrictEqual(await client.request('echo', { value: 'hi' }, { id: 1 }), {
				value: 'hi'
			});
		}
		assert.strictEqual(harness.registry.connection_count(), 3);
	});

	test('null disables the cap on the created registry', async () => {
		const stub = create_stub_upgrade();
		const { registry } = register_action_ws({
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget(),
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/ws',
			connection_closer: null,
			request_tracker: null,
			app: new Hono(),
			upgradeWebSocket: stub.upgradeWebSocket,
			allowed_origins: [],
			actions: [{ spec: echo_spec, handler: () => ({ value: 'x' }) }],
			db: create_stub_db(),
			max_connections_per_account: null,
			receive_timeout: null,
			log
		});

		const sockets = [];
		for (let i = 0; i < DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT + 1; i++) {
			sockets.push(await open_socket(stub));
		}
		assert.ok(sockets.every((s) => s.fake.closes.length === 0));
		assert.strictEqual(registry.connection_count(), DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT + 1);
	});

	test('defaults to DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT', async () => {
		const stub = create_stub_upgrade();
		const { registry } = register_action_ws({
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget(),
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/ws',
			connection_closer: null,
			request_tracker: null,
			app: new Hono(),
			upgradeWebSocket: stub.upgradeWebSocket,
			allowed_origins: [],
			actions: [{ spec: echo_spec, handler: () => ({ value: 'x' }) }],
			db: create_stub_db(),
			receive_timeout: null,
			log
		});

		const sockets = [];
		for (let i = 0; i < DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT + 1; i++) {
			sockets.push(await open_socket(stub));
		}
		assert.deepStrictEqual(sockets[0]!.fake.closes, [
			{ code: WS_CLOSE_CONNECTION_LIMIT, reason: WS_CLOSE_CONNECTION_LIMIT_REASON }
		]);
		assert.ok(sockets.slice(1).every((s) => s.fake.closes.length === 0));
		assert.strictEqual(registry.connection_count(), DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT);
	});

	test('throws alongside a supplied registry, which carries its own cap', () => {
		const stub = create_stub_upgrade();
		for (const max_connections_per_account of [1, null]) {
			assert.throws(
				() =>
					register_action_ws({
						record_role_snapshot_refusal: null,
						inbound_budget: new InboundBytesBudget(),
						notification_sender: noop_notification_sender,
						action_ip_rate_limiter: null,
						action_account_rate_limiter: null,
						action_mutation_rate_limiter: null,
						action_method_rate_limiters: new Map(),
						path: '/ws',
						connection_closer: null,
						request_tracker: null,
						app: new Hono(),
						upgradeWebSocket: stub.upgradeWebSocket,
						allowed_origins: [],
						actions: [{ spec: echo_spec, handler: () => ({ value: 'x' }) }],
						db: create_stub_db(),
						registry: new ConnectionRegistry(),
						max_connections_per_account,
						receive_timeout: null,
						log
					}),
				/max_connections_per_account configures the registry created for \/ws/
			);
		}
	});
});

describe('register_action_ws connection_closer', () => {
	const mount = (
		actions: Array<{ spec: ActionSpecUnion; handler?: () => unknown }>,
		connection_closer: ReturnType<typeof create_realtime_closer>
	) =>
		register_action_ws({
			record_role_snapshot_refusal: null,
			inbound_budget: new InboundBytesBudget(),
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: '/ws',
			connection_closer,
			request_tracker: null,
			app: new Hono(),
			upgradeWebSocket: create_stub_upgrade().upgradeWebSocket,
			allowed_origins: [],
			actions,
			db: create_stub_db(),
			receive_timeout: null,
			log
		});

	test('a successful mount adds its registry', () => {
		const closer = create_realtime_closer();
		mount([{ spec: echo_spec, handler: () => ({ value: 'x' }) }], closer);
		assert.strictEqual(closer.member_count(), 1);
	});

	test('a mount whose registry fails to compile adds nothing', () => {
		const closer = create_realtime_closer();
		const action = { spec: echo_spec, handler: () => ({ value: 'x' }) };
		assert.throws(() => mount([action, action], closer), /Duplicate WS action method/);
		assert.strictEqual(closer.member_count(), 0);
	});
});
