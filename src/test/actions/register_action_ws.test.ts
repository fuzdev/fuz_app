/**
 * Tests for register_action_ws — WebSocket JSON-RPC dispatch.
 *
 * Drives the dispatcher directly with a stub `upgradeWebSocket` that captures
 * the `createEvents` callback, then feeds onOpen/onMessage/onClose with a fake
 * Hono context and a fake `WSContext`. Exercises: envelope parsing, batch
 * rejection, per-action auth, input validation, handler dispatch, DEV output
 * validation, socket-scoped notify, per-socket signal, registry bookkeeping,
 * the message size cap, the per-account connection cap, the socket lifecycle
 * hooks, self-revocation (reply before close), the drop of every frame on a
 * socket the server closed, the frame queue while a socket is opening, the
 * server heartbeat, and the per-action rate limit.
 *
 * @module
 */

import { afterEach, describe, assert, test, vi } from 'vitest';
import { Hono } from 'hono';
import { WSContext } from 'hono/ws';
import {
	boolean,
	literal,
	object,
	parse_or_throw,
	string,
	void as fuz_void
} from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { ActingActor, create_uuid } from '#lib/primitive_schemas.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	DEFAULT_WS_RECEIVE_TIMEOUT,
	register_action_ws,
	WS_RECEIVE_TIMEOUT_MAX
} from '#lib/actions/register_action_ws.ts';
import {
	noop_notification_sender,
	type NotificationSender
} from '#lib/actions/notification_sender.ts';
import { create_jsonrpc_notification } from '#lib/http/jsonrpc_helpers.ts';
import {
	ERROR_DUPLICATE_REQUEST_ID,
	MAX_INBOUND_DISPATCHES_PER_CONNECTION,
	PRE_ADMISSION_QUEUE_BYTES_FACTOR,
	WS_INBOUND_CONNECTION_BYTES_OVERFLOW_MESSAGE,
	WS_INBOUND_DISPATCH_OVERFLOW_MESSAGE,
	WS_INBOUND_PROCESS_BYTES_OVERFLOW_MESSAGE,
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
	WS_CLOSE_CONNECTION_UNREGISTERED_REASON,
	WS_CLOSE_INTERNAL_ERROR,
	WS_CLOSE_MESSAGE_TOO_BIG,
	WS_CLOSE_POLICY_VIOLATION,
	WS_CLOSE_PRE_ADMISSION_OVERFLOW_REASON,
	WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT,
	WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT_REASON,
	WS_CLOSE_SESSION_REVOKED
} from '#lib/actions/transports.ts';
import type { BuiltinCredentialType } from '#lib/auth/credential_type_schema.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import {
	inbound_bytes_budget_per_connection,
	inbound_charge,
	INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN,
	INBOUND_BYTES_BUDGET_PER_PROCESS,
	InboundBytesBudget,
	MAX_JSON_TOKENS
} from '#lib/http/inbound_budget.ts';
import { to_ws_actions } from '#lib/actions/protocol.ts';
import { all_role_grant_offer_action_specs } from '#lib/auth/role_grant_offer_action_specs.ts';
import { role_grant_offer_notification_actions } from '#lib/auth/role_grant_offer_notifications.ts';
import { ERROR_INSUFFICIENT_PERMISSIONS, ERROR_PARAMS_PROTO_KEY } from '#lib/http/error_schemas.ts';
import { RateLimiter } from '#lib/rate_limiter.ts';
import {
	create_request_tracker,
	type EffectErrorContext,
	type RequestTracker
} from '#lib/http/pending_effects.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import { Db, no_nested_transaction } from '#lib/db/db.ts';
import { create_test_audit_event } from '#lib/testing/entities.ts';
import {
	create_realtime_closer,
	create_revocation_guard,
	queue_connection_close
} from '#lib/actions/connection_closer.ts';
import { SessionId } from '#lib/auth/account_schema.ts';
import { create_audit_emitter } from '#lib/auth/audit_emitter.ts';
import type { AuditLogEvent } from '#lib/auth/audit_log_schema.ts';
import { hash_session_token } from '#lib/auth/session_queries.ts';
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

const log = new Logger('test', { level: 'off' });

// --- spec fixtures -------------------------------------------------------

const echo_spec: RequestResponseActionSpec = {
	method: 'echo',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: object({ value: string }),
	output: object({ value: string }),
	async: true,
	description: 'echo'
};

const no_input_spec: RequestResponseActionSpec = {
	method: 'ping',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: literal(null),
	output: literal(null),
	async: true,
	description: 'ping'
};

const keeper_spec: RequestResponseActionSpec = {
	method: 'keeper_only',
	kind: 'request_response',
	initiator: 'frontend',
	auth: {
		account: 'required',
		actor: 'required',
		roles: ['keeper'],
		credential_types: ['daemon_token']
	},
	side_effects: false,
	input: object({ acting: ActingActor }),
	output: literal(null),
	async: true,
	description: 'keeper only'
};

const role_spec: RequestResponseActionSpec = {
	method: 'role_only',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: false,
	input: object({ acting: ActingActor }),
	output: literal(null),
	async: true,
	description: 'role only'
};

const specs: Array<ActionSpecUnion> = [echo_spec, no_input_spec, keeper_spec, role_spec];

// --- harness -------------------------------------------------------------

interface Harness {
	registry: ConnectionRegistry;
	fake: FakeWs;
	/** Returns a promise for async hooks; existing callers can still ignore it. */
	on_open: () => Promise<void>;
	on_message: (data: unknown) => Promise<void>;
	/** Returns a promise for async hooks; existing callers can still ignore it. */
	on_close: () => Promise<void>;
}

const build_harness = async (opts: {
	handlers: Record<string, (input: unknown, ctx: ActionContext) => unknown>;
	credential_type?: BuiltinCredentialType;
	role?: string;
	on_socket_open?: (ctx: SocketOpenContext) => void | Promise<void>;
	on_socket_close?: (ctx: SocketCloseContext) => void | Promise<void>;
	receive_timeout?: number | null;
	actions?: Array<{
		spec: ActionSpecUnion;
		handler?: (input: unknown, ctx: ActionContext) => unknown;
	}>;
	action_ip_rate_limiter?: RateLimiter | null;
	action_account_rate_limiter?: RateLimiter | null;
	action_mutation_rate_limiter?: RateLimiter | null;
	action_method_rate_limiters?: ReadonlyMap<string, RateLimiter>;
	max_message_bytes?: number;
	on_effect_error?: (error: unknown, context: EffectErrorContext) => void;
	notification_sender?: NotificationSender;
	request_tracker?: RequestTracker | null;
	inbound_budget?: InboundBytesBudget;
}): Promise<Harness> => {
	const stub = create_stub_upgrade();
	const actions =
		opts.actions ?? specs.map((spec) => ({ spec, handler: opts.handlers[spec.method] }));
	const stub_db = create_stub_db();
	const { registry } = register_action_ws({
		record_role_snapshot_refusal: null,
		notification_sender: opts.notification_sender ?? noop_notification_sender,
		path: '/ws',
		connection_closer: null,
		request_tracker: opts.request_tracker ?? null,
		app: new Hono(),
		upgradeWebSocket: stub.upgradeWebSocket,
		allowed_origins: [],
		actions,
		db: stub_db,
		on_socket_open: opts.on_socket_open,
		on_socket_close: opts.on_socket_close,
		receive_timeout: opts.receive_timeout ?? null,
		action_ip_rate_limiter: opts.action_ip_rate_limiter ?? null,
		action_account_rate_limiter: opts.action_account_rate_limiter ?? null,
		action_mutation_rate_limiter: opts.action_mutation_rate_limiter ?? null,
		action_method_rate_limiters: opts.action_method_rate_limiters ?? new Map(),
		max_message_bytes: opts.max_message_bytes,
		inbound_budget: opts.inbound_budget ?? new InboundBytesBudget(),
		on_effect_error: opts.on_effect_error,
		log
	});

	const c = create_fake_hono_context({
		credential_type: opts.credential_type ?? 'session',
		role: opts.role
	});
	const events = await stub.get_create_events()(c);
	const fake = create_fake_ws();

	return {
		registry,
		fake,
		on_open: async () => {
			await (events.onOpen?.(new Event('open'), fake.ws) as Promise<void> | void);
		},
		on_message: async (data: unknown) => {
			const event = new MessageEvent('message', {
				data: typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data)
			});
			if (events.onMessage) await dispatch_ws_message(events.onMessage, event, fake.ws);
		},
		on_close: async () => {
			await (events.onClose?.(new CloseEvent('close'), fake.ws) as Promise<void> | void);
		}
	};
};

const parse_json = (s: string): any => JSON.parse(s);

// --- tests ---------------------------------------------------------------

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

describe('register_action_ws socket lifecycle hooks', () => {
	test('on_socket_open fires once with connection_id, identity, notify, signal', async () => {
		let captured: SocketOpenContext | null = null;
		let calls = 0;
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			on_socket_open: (ctx) => {
				calls++;
				captured = ctx;
			}
		});

		await h.on_open();
		assert.strictEqual(calls, 1);
		assert.ok(captured);
		const ctx = captured as SocketOpenContext;
		assert.strictEqual(typeof ctx.connection_id, 'string');
		assert.ok(ctx.connection_id.length > 0);
		assert.strictEqual(ctx.identity.account_id, 'acct-test'); // create_test_account's default id, from create_fake_hono_context
		assert.strictEqual(typeof ctx.identity.session_hash, 'string'); // session credential
		assert.strictEqual(ctx.identity.api_token_id, null);
		assert.strictEqual(typeof ctx.notify, 'function');
		assert.ok(ctx.signal instanceof AbortSignal);
	});

	test('on_socket_open runs after add_connection — registry is ready inside the hook', async () => {
		let is_ready_inside: boolean | null = null;
		let captured_registry: ConnectionRegistry | null = null;
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			on_socket_open: () => {
				is_ready_inside = captured_registry!.connection_count() > 0;
			}
		});
		captured_registry = h.registry;

		await h.on_open();
		assert.strictEqual(is_ready_inside, true);
	});

	test('on_socket_open notify routes a notification back to the originating socket', async () => {
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			on_socket_open: (ctx) => {
				ctx.notify('hello', { connection_id: ctx.connection_id });
			}
		});

		await h.on_open();
		assert.strictEqual(h.fake.sends.length, 1);
		const msg = parse_json(h.fake.sends[0]!);
		assert.strictEqual(msg.method, 'hello');
		assert.strictEqual(typeof msg.params.connection_id, 'string');
		// no `id` — it's a notification
		assert.strictEqual('id' in msg, false);
	});

	test('on_socket_open signal and per-message signals both abort on socket close', async () => {
		// Layered signals: open sees the socket-wide controller's signal;
		// handlers see a per-request composite (socket + per-request
		// controller) so explicit cancel can target one request. The two
		// references differ, but both fire on close.
		const captured: { open: AbortSignal | null; handler: AbortSignal | null } = {
			open: null,
			handler: null
		};
		const h = await build_harness({
			handlers: {
				echo: (_input, ctx) => {
					captured.handler = ctx.signal;
					return { value: 'x' };
				}
			},
			on_socket_open: (ctx) => {
				captured.open = ctx.signal;
			}
		});

		await h.on_open();
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } });
		assert.ok(captured.open);
		assert.ok(captured.handler);

		assert.strictEqual(captured.open.aborted, false);
		assert.strictEqual(captured.handler.aborted, false);
		await h.on_close();
		assert.strictEqual(captured.open.aborted, true);
		assert.strictEqual(captured.handler.aborted, true);
	});

	test('on_socket_open is awaited before onMessage dispatches', async () => {
		const events: Array<string> = [];
		const h = await build_harness({
			handlers: {
				echo: () => {
					events.push('handler');
					return { value: 'x' };
				}
			},
			on_socket_open: async () => {
				events.push('open:start');
				await new Promise((resolve) => setTimeout(resolve, 10));
				events.push('open:end');
			}
		});

		// Simulate real adapter: open fires, then messages arrive. Caller drives
		// them in sequence (awaiting open before sending is the harness contract).
		const open_promise = h.on_open();
		await open_promise;
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } });

		assert.deepStrictEqual(events, ['open:start', 'open:end', 'handler']);
	});

	test('on_socket_open that throws closes the socket with an error frame + code 1011', async () => {
		expect_logged_error('on_socket_open failed — closing socket: Error: bootstrap boom');
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			on_socket_open: () => {
				throw new Error('bootstrap boom');
			}
		});

		await h.on_open();
		// error frame written, then close called
		assert.strictEqual(h.fake.sends.length, 1);
		const err = parse_json(h.fake.sends[0]!);
		assert.strictEqual(err.error.code, JSONRPC_ERROR_CODES.internal_error);
		assert.strictEqual(h.fake.closes.length, 1);
		assert.strictEqual(h.fake.closes[0]!.code, 1011);
	});

	test('on_socket_close fires with connection_id + identity after registry.remove_connection', async () => {
		let open_seen_connection_id: string | null = null;
		let close_seen_connection_id: string | null = null;
		let close_seen_account_id: string | null = null;
		let transport_ready_inside_close: boolean | null = null;
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			on_socket_open: (ctx) => {
				open_seen_connection_id = ctx.connection_id;
			},
			on_socket_close: (ctx) => {
				close_seen_connection_id = ctx.connection_id;
				close_seen_account_id = ctx.identity.account_id;
				transport_ready_inside_close = h.registry.connection_count() > 0;
			}
		});

		await h.on_open();
		assert.strictEqual(h.registry.connection_count() > 0, true);
		await h.on_close();

		// the hook saw the open-time connection_id and identity, with the
		// connection already gone from the registry
		assert.strictEqual(typeof close_seen_connection_id, 'string');
		assert.strictEqual(close_seen_connection_id, open_seen_connection_id);
		assert.strictEqual(close_seen_account_id, 'acct-test');
		assert.strictEqual(transport_ready_inside_close, false);
		assert.strictEqual(h.registry.connection_count() > 0, false);
	});

	test('a slow on_socket_close never holds the closed connection in the registry', async () => {
		// a dead entry would still be broadcast to and still count toward the
		// per-account cap for as long as the hook runs
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let hook_started = false;
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			on_socket_close: async () => {
				hook_started = true;
				await released;
			}
		});

		await h.on_open();
		const closing = h.on_close();
		assert.strictEqual(hook_started, true);
		assert.strictEqual(h.registry.connection_count(), 0);

		release();
		await closing;
		assert.strictEqual(h.registry.connection_count(), 0);
	});

	test('on_socket_close identity stays readable after audit-revocation wipes registry state', async () => {
		// Models the audit-guard path: `registry.close_connections` with an `account` target
		// clears the registry's internal identity map and calls `ws.close()`.
		// Hono then fires onClose. The hook must still see the identity because
		// it was captured at open time, independently of the registry.
		let close_identity_account: string | null = null;
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			on_socket_close: (ctx) => {
				close_identity_account = ctx.identity.account_id;
			}
		});

		await h.on_open();
		// audit guard path — clears identity map and calls ws.close()
		const closed = h.registry.close_connections({
			kind: 'account',
			account_id: 'acct-test' as never
		});
		assert.strictEqual(closed, 1);
		assert.strictEqual(h.registry.connection_count() > 0, false); // identity map already cleared
		// Hono would fire onClose in response to ws.close(); simulate that.
		await h.on_close();

		// Identity still valid inside the hook despite registry having been wiped.
		assert.strictEqual(close_identity_account, 'acct-test');
	});

	test('on_socket_close error is logged and swallowed (registry still cleans up)', async () => {
		expect_logged_error('on_socket_close failed: Error: cleanup boom');
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			on_socket_close: () => {
				throw new Error('cleanup boom');
			}
		});

		await h.on_open();
		assert.strictEqual(h.registry.connection_count() > 0, true);
		// Must not throw despite the hook throwing.
		await h.on_close();
		assert.strictEqual(h.registry.connection_count() > 0, false);
	});

	test('on_socket_close is skipped when the socket never opened', async () => {
		let close_calls = 0;
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			on_socket_close: () => {
				close_calls++;
			}
		});

		// Drive onClose without ever opening — no captured_connection_id,
		// so the hook is not invoked (there's nothing to clean up for this socket).
		await h.on_close();
		assert.strictEqual(close_calls, 0);
	});
});

describe('register_action_ws self-revocation', () => {
	// A socket can revoke the credential it is running on —
	// `account_session_revoke_all` over the session's own socket, say. The
	// caller must read its reply before the socket is closed, so the reply is
	// sent before the per-message queues flush: the handler's close is on the
	// post-commit queue, and so is the audit listeners'.

	const SESSION_ID = 's1'; // what `create_fake_hono_context` registers a session socket under

	const revoke_self_spec: RequestResponseActionSpec = {
		method: 'revoke_self',
		kind: 'request_response',
		initiator: 'frontend',
		auth: { account: 'required', actor: 'none' },
		side_effects: true,
		input: fuz_void,
		output: object({ revoked: boolean }),
		async: true,
		description: 'revoke the session this socket is on'
	};

	/** Mount `revoke_self` and open one socket whose sends and closes land on one timeline. */
	const open_self_revoking_socket = async (
		handler: (ctx: ActionContext, registry: ConnectionRegistry) => void | Promise<void>,
		db: Db = create_stub_db()
	): Promise<{ timeline: Array<string>; request: () => Promise<void> }> => {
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
			actions: [
				{
					spec: revoke_self_spec,
					handler: async (_input: unknown, ctx: ActionContext) => {
						await handler(ctx, registry);
						return { revoked: true };
					}
				}
			],
			db,
			receive_timeout: null,
			log
		});
		const events = await stub.get_create_events()(
			create_fake_hono_context({ credential_type: 'session', auth_session_id: SESSION_ID })
		);
		const timeline: Array<string> = [];
		const ws = new WSContext({
			readyState: 1,
			send: (data) => {
				const message = JSON.parse(data as string) as { id?: unknown; result?: unknown };
				timeline.push(`reply ${String(message.id)} ${JSON.stringify(message.result)}`);
			},
			close: (code) => {
				timeline.push(`close ${code}`);
			}
		});
		await (events.onOpen?.(new Event('open'), ws) as Promise<void> | void);
		return {
			timeline,
			request: async () => {
				const event = new MessageEvent('message', {
					data: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'revoke_self' })
				});
				if (events.onMessage) await dispatch_ws_message(events.onMessage, event, ws);
			}
		};
	};

	test('a handler that closes its own socket post-commit is answered first', async () => {
		const { timeline, request } = await open_self_revoking_socket((ctx, registry) => {
			queue_connection_close(ctx, registry, {
				kind: 'session',
				session_hash: hash_session_token(SESSION_ID)
			});
		});

		await request();

		assert.deepStrictEqual(timeline, [
			'reply 1 {"revoked":true}',
			`close ${WS_CLOSE_SESSION_REVOKED}`
		]);
	});

	test('an audit listener that closes the socket is behind the reply too', async () => {
		// the listener-only wiring: nothing in the handler closes, the WS auth
		// guard does when the `session_revoke` row is announced
		const audit_event: AuditLogEvent = create_test_audit_event({
			event_type: 'session_revoke',
			metadata: { session_id: hash_session_token(SESSION_ID) }
		});
		const audit = create_audit_emitter({ db: create_stub_db(), log });
		// the action's transaction answers the success row's INSERT
		const db = new Db({
			client: { query: async () => ({ rows: [] }) },
			transaction: async (fn) =>
				fn(
					new Db({
						client: { query: async <T>() => ({ rows: [audit_event] as Array<T> }) },
						transaction: no_nested_transaction
					})
				)
		});
		let guarded = false;
		const { timeline, request } = await open_self_revoking_socket(async (ctx, registry) => {
			if (!guarded) {
				guarded = true;
				audit.add_listener(create_revocation_guard(registry, log));
			}
			await audit.emit(ctx, {
				event_type: 'session_revoke',
				metadata: { session_id: parse_or_throw(SessionId, hash_session_token(SESSION_ID)) }
			});
		}, db);

		await request();

		assert.deepStrictEqual(timeline, [
			'reply 1 {"revoked":true}',
			`close ${WS_CLOSE_SESSION_REVOKED}`
		]);
	});
});

describe('register_action_ws a server-closed socket dispatches nothing', () => {
	// A runtime adapter can keep delivering inbound frames after the server
	// calls `ws.close(…)`, until the close handshake completes (`@hono/node-server`
	// does, up to the `ws` close timeout when the client withholds its close
	// frame). The fake `WSContext` models exactly that client: it records the
	// close and keeps accepting `on_message`.
	const echo_request = { jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } };

	/** A harness whose `echo` handler counts its runs. */
	const build_counting_harness = async (
		opts: Partial<Parameters<typeof build_harness>[0]> = {}
	): Promise<{ h: Harness; runs: () => number }> => {
		let runs = 0;
		const h = await build_harness({
			...opts,
			handlers: {
				echo: (input) => {
					runs++;
					return input;
				}
			}
		});
		return { h, runs: () => runs };
	};

	test('after a revocation', async () => {
		const { h, runs } = await build_counting_harness();
		await h.on_open();
		await h.on_message(echo_request);
		assert.strictEqual(runs(), 1);
		assert.strictEqual(h.fake.sends.length, 1);

		assert.strictEqual(
			h.registry.close_connections({ kind: 'account', account_id: 'acct-test' as never }),
			1
		);
		assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_SESSION_REVOKED);

		// the client withholds its close frame and keeps sending
		await h.on_message(echo_request);
		await h.on_message({ jsonrpc: '2.0', id: 2, method: 'nope' });
		await h.on_message('not json');

		assert.strictEqual(runs(), 1, 'the revoked socket ran no further handler');
		assert.strictEqual(h.fake.sends.length, 1, 'and got no further reply, error replies included');
	});

	test('an oversized frame on a revoked socket sends no second close', async () => {
		const { h, runs } = await build_counting_harness({ max_message_bytes: 256 });
		await h.on_open();
		h.registry.close_connections({ kind: 'account', account_id: 'acct-test' as never });
		assert.strictEqual(h.fake.closes.length, 1);

		await h.on_message({
			jsonrpc: '2.0',
			id: 1,
			method: 'echo',
			params: { value: 'x'.repeat(300) }
		});

		assert.strictEqual(runs(), 0);
		assert.deepStrictEqual(
			h.fake.closes.map((close) => close.code),
			[WS_CLOSE_SESSION_REVOKED],
			'the socket is already ended — nothing more is read from it, the size check included'
		);
	});

	test('after a cap eviction', async () => {
		const stub = create_stub_upgrade();
		const runs: Array<string> = [];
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
			actions: [
				{
					spec: echo_spec,
					handler: (input) => {
						runs.push((input as { value: string }).value);
						return input;
					}
				}
			],
			db: create_stub_db(),
			max_connections_per_account: 1,
			receive_timeout: null,
			log
		});
		const open = async (): Promise<{ fake: FakeWs; send: (value: string) => Promise<void> }> => {
			const events = await stub.get_create_events()(
				create_fake_hono_context({ credential_type: 'session' })
			);
			const fake = create_fake_ws();
			await (events.onOpen?.(new Event('open'), fake.ws) as Promise<void> | void);
			return {
				fake,
				send: async (value) => {
					const event = new MessageEvent('message', {
						data: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value } })
					});
					if (events.onMessage) await dispatch_ws_message(events.onMessage, event, fake.ws);
				}
			};
		};

		const oldest = await open();
		const newest = await open();
		assert.strictEqual(oldest.fake.closes[0]!.code, WS_CLOSE_CONNECTION_LIMIT);

		await oldest.send('from the evicted socket');
		await newest.send('from the live socket');

		assert.deepStrictEqual(runs, ['from the live socket']);
		assert.deepStrictEqual(oldest.fake.sends, []);
	});

	test('after a heartbeat timeout, which also unregisters the connection', async () => {
		vi.useFakeTimers();
		try {
			const { h, runs } = await build_counting_harness({ receive_timeout: 200 });
			await h.on_open();
			assert.strictEqual(h.registry.connection_count(), 1);

			vi.advanceTimersByTime(250);
			assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT);
			assert.strictEqual(
				h.registry.connection_count(),
				0,
				'a socket the server closed is no longer a broadcast target'
			);

			await h.on_message(echo_request);
			assert.strictEqual(runs(), 0);
			assert.deepStrictEqual(h.fake.sends, []);
		} finally {
			vi.useRealTimers();
		}
	});

	test('after an oversized message', async () => {
		const { h, runs } = await build_counting_harness({ max_message_bytes: 256 });
		await h.on_open();
		await h.on_message({
			jsonrpc: '2.0',
			id: 1,
			method: 'echo',
			params: { value: 'x'.repeat(300) }
		});
		assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_MESSAGE_TOO_BIG);
		assert.strictEqual(h.registry.connection_count(), 0);

		await h.on_message(echo_request);
		assert.strictEqual(runs(), 0);
		assert.deepStrictEqual(h.fake.sends, []);
	});

	test('after a failed on_socket_open', async () => {
		expect_logged_error('on_socket_open failed — closing socket: Error: bootstrap boom');
		const { h, runs } = await build_counting_harness({
			on_socket_open: () => {
				throw new Error('bootstrap boom');
			}
		});
		await h.on_open();
		assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_INTERNAL_ERROR);
		assert.strictEqual(h.registry.connection_count(), 0);
		const sends_at_close = h.fake.sends.length;

		await h.on_message(echo_request);
		assert.strictEqual(runs(), 0);
		assert.strictEqual(h.fake.sends.length, sends_at_close);
	});

	test('a connection removed from the registry without a close is ended on its next frame', async () => {
		const captured: { open: SocketOpenContext | null } = { open: null };
		const { h, runs } = await build_counting_harness({
			on_socket_open: (ctx) => {
				captured.open = ctx;
			}
		});
		await h.on_open();
		assert.ok(captured.open);

		// removal alone — no close frame, no abort: the registry is the
		// authority, and the socket must not linger reading and never answering
		h.registry.remove_connection(captured.open.connection_id);
		assert.deepStrictEqual(h.fake.closes, []);
		await h.on_message(echo_request);

		assert.strictEqual(runs(), 0);
		assert.deepStrictEqual(h.fake.sends, []);
		assert.deepStrictEqual(h.fake.closes, [
			{ code: WS_CLOSE_INTERNAL_ERROR, reason: WS_CLOSE_CONNECTION_UNREGISTERED_REASON }
		]);
		assert.strictEqual(captured.open.signal.aborted, true);

		// ended: later frames are dropped without a second close
		await h.on_message(echo_request);
		assert.strictEqual(h.fake.closes.length, 1);
	});

	test('an unregistered socket is ended even with the receive timeout off, however chatty', async () => {
		vi.useFakeTimers();
		try {
			const captured: { open: SocketOpenContext | null } = { open: null };
			const { h, runs } = await build_counting_harness({
				receive_timeout: null,
				on_socket_open: (ctx) => {
					captured.open = ctx;
				}
			});
			await h.on_open();
			h.registry.remove_connection(captured.open!.connection_id);

			for (let i = 0; i < 5; i++) {
				vi.advanceTimersByTime(1000);
				await h.on_message(echo_request);
			}

			assert.strictEqual(runs(), 0);
			assert.deepStrictEqual(
				h.fake.closes.map((close) => close.code),
				[WS_CLOSE_INTERNAL_ERROR],
				'ended on the first frame, not left open for the client to keep feeding'
			);
		} finally {
			vi.useRealTimers();
		}
	});

	test('an in-flight handler sees its signal abort at revocation, before the close lands', async () => {
		const started = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		const h = await build_harness({
			handlers: {
				echo: async (input, ctx) => {
					started.resolve(ctx.signal);
					await release.promise;
					return input;
				}
			}
		});
		await h.on_open();
		const in_flight = h.on_message(echo_request);
		const signal = await started.promise;
		assert.strictEqual(signal.aborted, false);

		h.registry.close_connections({ kind: 'account', account_id: 'acct-test' as never });
		// no `on_close` yet — the close handshake has not landed
		assert.strictEqual(signal.aborted, true);

		release.resolve();
		await in_flight;
	});

	test('an in-flight handler sees its signal abort at a heartbeat timeout', async () => {
		vi.useFakeTimers();
		try {
			const captured: { signal: AbortSignal | null } = { signal: null };
			const h = await build_harness({
				handlers: { echo: () => ({ value: 'x' }) },
				receive_timeout: 200,
				on_socket_open: (ctx) => {
					captured.signal = ctx.signal;
				}
			});
			await h.on_open();
			assert.ok(captured.signal);
			assert.strictEqual(captured.signal.aborted, false);

			vi.advanceTimersByTime(250);

			assert.strictEqual(captured.signal.aborted, true);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('register_action_ws frames during on_socket_open', () => {
	const PRE_OPEN_OVERFLOW_CLOSE = {
		code: WS_CLOSE_POLICY_VIOLATION,
		reason: WS_CLOSE_PRE_ADMISSION_OVERFLOW_REASON
	};

	/**
	 * A harness whose `on_socket_open` holds the socket in its opening phase
	 * until `release` — admitted, hook not yet returned, inbound frames queued.
	 */
	const build_opening_harness = async (
		max_message_bytes: number
	): Promise<{
		h: Harness;
		handled: Array<string>;
		opening: Promise<void>;
		release: () => void;
	}> => {
		const hook = Promise.withResolvers<void>();
		const handled: Array<string> = [];
		const h = await build_harness({
			handlers: {
				echo: (input) => {
					handled.push((input as { value: string }).value);
					return input;
				}
			},
			max_message_bytes,
			on_socket_open: () => hook.promise
		});
		const opening = h.on_open();
		return { h, handled, opening, release: hook.resolve };
	};

	/** An `echo` request frame of exactly `bytes` UTF-8 bytes, its value mostly `fill`. */
	// each frame takes a fresh id — frames queued together run concurrently
	// once dispatched, and a request reusing a live id is refused
	let next_frame_id = 0;
	const frame_of = (bytes: number, fill = 'x'): string => {
		const encoder = new TextEncoder();
		const id = ++next_frame_id;
		const build = (value: string): string =>
			JSON.stringify({ jsonrpc: '2.0', id, method: 'echo', params: { value } });
		const room = bytes - encoder.encode(build('')).length;
		const fill_bytes = encoder.encode(fill).length;
		const frame = build(fill.repeat(Math.floor(room / fill_bytes)) + 'x'.repeat(room % fill_bytes));
		assert.strictEqual(encoder.encode(frame).length, bytes);
		return frame;
	};

	test('the queue admits frames up to the byte budget, and the frame past it closes the socket', async () => {
		const max_message_bytes = 1000;
		const { h, handled, opening, release } = await build_opening_harness(max_message_bytes);
		const budget = PRE_ADMISSION_QUEUE_BYTES_FACTOR * max_message_bytes;

		// four full-size frames fill the budget exactly — far below the frame cap
		const queued: Array<Promise<void>> = [];
		for (let i = 0; i < PRE_ADMISSION_QUEUE_BYTES_FACTOR; i++) {
			queued.push(h.on_message(frame_of(max_message_bytes)));
		}
		assert.strictEqual(PRE_ADMISSION_QUEUE_BYTES_FACTOR * max_message_bytes, budget);
		assert.deepStrictEqual(h.fake.closes, [], 'exactly the budget is admitted');

		// one small frame more passes it
		await h.on_message(frame_of(100));

		assert.deepStrictEqual(h.fake.closes, [PRE_OPEN_OVERFLOW_CLOSE]);
		assert.strictEqual(h.registry.connection_count(), 0);
		release();
		await opening;
		await Promise.all(queued);
		assert.deepStrictEqual(handled, [], 'the queued frames are dropped with the socket');
	});

	test('the byte budget counts UTF-8 bytes, not characters', async () => {
		const max_message_bytes = 1000;
		const { h, opening, release } = await build_opening_harness(max_message_bytes);

		// each frame is under the message cap in bytes and well under it in
		// characters: five of them fit a character count of the budget, not a
		// byte count
		const frame = frame_of(999, '€');
		assert.ok(frame.length * 5 < PRE_ADMISSION_QUEUE_BYTES_FACTOR * max_message_bytes);
		const queued: Array<Promise<void>> = [];
		for (let i = 0; i < PRE_ADMISSION_QUEUE_BYTES_FACTOR; i++) queued.push(h.on_message(frame));
		assert.deepStrictEqual(h.fake.closes, []);

		await h.on_message(frame);

		assert.deepStrictEqual(h.fake.closes, [PRE_OPEN_OVERFLOW_CLOSE]);
		release();
		await opening;
		await Promise.all(queued);
	});

	test('frames within the budget dispatch once the hook returns, and no budget applies after', async () => {
		const max_message_bytes = 1000;
		const { h, handled, opening, release } = await build_opening_harness(max_message_bytes);

		const queued = [h.on_message(frame_of(900)), h.on_message(frame_of(900))];
		release();
		await opening;
		await Promise.all(queued);
		assert.strictEqual(handled.length, 2);

		// open now: frames dispatch directly and no queue budget applies
		for (let i = 0; i < 6; i++) await h.on_message(frame_of(900));
		assert.strictEqual(handled.length, 8);
		assert.deepStrictEqual(h.fake.closes, []);
	});

	test('a reply to a request the hook awaits on its own connection waits for the hook', async () => {
		const outcomes: { awaited: unknown; detached: Promise<unknown> | null } = {
			awaited: null,
			detached: null
		};
		const holder: { registry: ConnectionRegistry | null } = { registry: null };
		const h = await build_harness({
			handlers: { echo: (input) => input },
			on_socket_open: async (ctx) => {
				const registry = holder.registry!;
				// started without awaiting — resolves once the hook has returned
				outcomes.detached = registry.request_connection(ctx.connection_id, 'peer/ping', {
					nonce: 1
				});
				// awaited — the client's reply is queued behind this very hook
				outcomes.awaited = await registry.request_connection(
					ctx.connection_id,
					'peer/ping',
					{ nonce: 2 },
					{ timeout_ms: 60 }
				);
			}
		});
		holder.registry = h.registry;

		const opening = h.on_open();
		// let the hook run up to its await
		await new Promise((resolve) => setTimeout(resolve, 5));
		// the client answers both server-initiated requests at once
		const requests = h.fake.sends.map((frame) => parse_json(frame));
		assert.deepStrictEqual(
			requests.map((request) => request.method),
			['peer/ping', 'peer/ping']
		);
		const replies = requests.map((request) =>
			h.on_message({ jsonrpc: '2.0', id: request.id, result: { nonce: request.params.nonce } })
		);
		await opening;
		await Promise.all(replies);

		assert.deepStrictEqual(
			outcomes.awaited,
			{ ok: false, error: { kind: 'timeout' } },
			'the awaited self-request never sees its reply'
		);
		assert.deepStrictEqual(await outcomes.detached, { ok: true, value: { nonce: 1 } });
	});
});

describe('register_action_ws receive timeout', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	test('DEFAULT_WS_RECEIVE_TIMEOUT is 60 s', () => {
		// the Rust spine's `DEFAULT_WS_RECEIVE_TIMEOUT` — a client tunes its heartbeat to either
		assert.strictEqual(DEFAULT_WS_RECEIVE_TIMEOUT, 60_000);
	});

	test('silent socket past timeout closes with 4003 (server heartbeat timeout)', async () => {
		vi.useFakeTimers();
		// tick interval = max(100, timeout/2) = 100 — the first tick after
		// open evaluates silence and closes.
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: 200
		});
		await h.on_open();
		assert.strictEqual(h.fake.closes.length, 0);

		vi.advanceTimersByTime(250);

		assert.strictEqual(h.fake.closes.length, 1);
		assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT);
		assert.strictEqual(h.fake.closes[0]!.reason, WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT_REASON);
	});

	test('incoming message resets the receive-silence window', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: (input) => ({ value: (input as { value: string }).value }) },
			receive_timeout: 400
		});
		await h.on_open();

		// Just before the first tick at t=200, drive a message.
		vi.advanceTimersByTime(150);
		await h.on_message({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'x' } });

		// Advance past the original threshold (400ms). Without the activity
		// reset, tick at t=400 would have closed (silence=400). With reset at
		// t=150, silence at t=400 is only 250 — still alive.
		vi.advanceTimersByTime(250);
		assert.strictEqual(h.fake.closes.length, 0);

		// Advance to the new threshold from the message — silence 400 from t=150.
		vi.advanceTimersByTime(400);
		assert.strictEqual(h.fake.closes.length, 1);
		assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT);
	});

	test('cold-start grace — no close before timeout elapses since open', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: 400
		});
		await h.on_open();

		// Any tick firing before silence reaches timeout must leave the socket open.
		vi.advanceTimersByTime(399);
		assert.strictEqual(h.fake.closes.length, 0);

		// Once past the threshold, the next tick closes.
		vi.advanceTimersByTime(200);
		assert.strictEqual(h.fake.closes.length, 1);
		assert.strictEqual(h.fake.closes[0]!.code, WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT);
	});

	test('a receive_timeout that is not positive or past the timer max throws at registration', async () => {
		for (const receive_timeout of [
			0,
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			WS_RECEIVE_TIMEOUT_MAX + 1
		]) {
			await assert_rejects(
				() => build_harness({ handlers: {}, receive_timeout }),
				/receive_timeout must be a positive number of ms up to 2147483647/
			);
		}
	});

	test('a max_message_bytes whose one message could pass the process byte budget throws at registration', async () => {
		// the largest cap whose worst charge fits: its bytes plus every token's estimate
		const largest = INBOUND_BYTES_BUDGET_PER_PROCESS - MAX_JSON_TOKENS * 256;
		await build_harness({ handlers: {}, max_message_bytes: largest });
		await assert_rejects(
			() => build_harness({ handlers: {}, max_message_bytes: largest + 1 }),
			/max_message_bytes for \/ws: .* past the process's in-flight budget/
		);
	});

	test('WS_RECEIVE_TIMEOUT_MAX itself registers', async () => {
		// the longest delay a timer honors — 2³¹ − 1 ms
		assert.strictEqual(WS_RECEIVE_TIMEOUT_MAX, 2 ** 31 - 1);
		await build_harness({ handlers: {}, receive_timeout: WS_RECEIVE_TIMEOUT_MAX });
	});

	test('receive_timeout: null disables the timer (silent socket stays open)', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: null
		});
		await h.on_open();

		vi.advanceTimersByTime(10_000);

		assert.strictEqual(h.fake.closes.length, 0);
	});

	test('a socket revoked in the tick after admission starts no receive timer', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: 200
		});
		// `onOpen` admits synchronously here and resumes a microtask later; a
		// revocation lands in between
		const opening = h.on_open();
		assert.strictEqual(
			h.registry.close_connections({ kind: 'account', account_id: 'acct-test' as never }),
			1
		);
		await opening;

		vi.advanceTimersByTime(2000);

		assert.deepStrictEqual(
			h.fake.closes.map((close) => close.code),
			[WS_CLOSE_SESSION_REVOKED],
			'no receive timeout fires on a socket that already ended'
		);
		assert.strictEqual(vi.getTimerCount(), 0, 'and no interval is left running');
	});

	test('onClose leaves no receive timer behind on a socket that ended before it', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: 200
		});
		const opening = h.on_open();
		h.registry.close_connections({ kind: 'account', account_id: 'acct-test' as never });
		await opening;

		await h.on_close();

		assert.strictEqual(vi.getTimerCount(), 0);
		const closes = h.fake.closes.length;
		vi.advanceTimersByTime(2000);
		assert.strictEqual(h.fake.closes.length, closes);
	});

	test('timer is stopped on close', async () => {
		vi.useFakeTimers();
		const h = await build_harness({
			handlers: { echo: () => ({ value: 'x' }) },
			receive_timeout: 400
		});
		await h.on_open();
		await h.on_close();

		// If the timer were still live, the next tick would record a close —
		// assert none is recorded.
		vi.advanceTimersByTime(1000);
		assert.strictEqual(h.fake.closes.length, 0);
	});
});

describe('register_action_ws rate limit', () => {
	const make_limiter = (max_attempts: number): RateLimiter =>
		new RateLimiter({
			max_attempts,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: null
		});

	const account_keyed_spec: RequestResponseActionSpec = {
		method: 'throttled_echo',
		kind: 'request_response',
		initiator: 'frontend',
		auth: { account: 'required', actor: 'none' },
		side_effects: false,
		input: object({ value: string }),
		output: object({ value: string }),
		async: true,
		description: 'Account-keyed throttled echo',
		rate_limit: 'account'
	};

	test('registration rejects public + account', () => {
		const stub = create_stub_upgrade();
		const bad_spec: RequestResponseActionSpec = {
			...account_keyed_spec,
			auth: { account: 'none', actor: 'none' }
		};
		const stub_db = create_stub_db();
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
					actions: [{ spec: bad_spec, handler: () => ({ value: 'x' }) }],
					db: stub_db,
					receive_timeout: null,
					log
				}),
			/auth\.account !== 'required'.*account-keyed/
		);
	});

	test('account limiter blocks once exhausted', async () => {
		const limiter = make_limiter(2);
		const h = await build_harness({
			handlers: {},
			actions: [{ spec: account_keyed_spec, handler: (input) => input }],
			action_account_rate_limiter: limiter
		});
		await h.on_open();

		const send = (id: number) =>
			h.on_message({ jsonrpc: '2.0', method: 'throttled_echo', params: { value: 'x' }, id });

		await send(1);
		await send(2);
		await send(3);

		assert.strictEqual(h.fake.sends.length, 3);
		const r1 = parse_json(h.fake.sends[0]!);
		const r2 = parse_json(h.fake.sends[1]!);
		const r3 = parse_json(h.fake.sends[2]!);
		assert.strictEqual(r1.result?.value, 'x');
		assert.strictEqual(r2.result?.value, 'x');
		assert.strictEqual(r3.error?.code, JSONRPC_ERROR_CODES.rate_limited);
		assert.strictEqual(typeof r3.error?.data?.retry_after, 'number');
	});

	// The limiter runs ahead of param validation, matching the Rust
	// dispatcher: malformed calls are charged too.
	test('malformed params still charge the budget — third call is rate_limited', async () => {
		const limiter = make_limiter(2);
		const h = await build_harness({
			handlers: {},
			actions: [{ spec: account_keyed_spec, handler: (input) => input }],
			action_account_rate_limiter: limiter
		});
		await h.on_open();

		// `value` must be a string — every call is malformed.
		const send = (id: number) =>
			h.on_message({ jsonrpc: '2.0', method: 'throttled_echo', params: { value: 42 }, id });

		await send(1);
		await send(2);
		await send(3);

		assert.strictEqual(h.fake.sends.length, 3);
		assert.strictEqual(
			parse_json(h.fake.sends[0]!).error?.code,
			JSONRPC_ERROR_CODES.invalid_params
		);
		assert.strictEqual(
			parse_json(h.fake.sends[1]!).error?.code,
			JSONRPC_ERROR_CODES.invalid_params
		);
		assert.strictEqual(parse_json(h.fake.sends[2]!).error?.code, JSONRPC_ERROR_CODES.rate_limited);
	});

	test('malformed params on a non-limited spec are still invalid_params', async () => {
		const limiter = make_limiter(1);
		const h = await build_harness({
			handlers: { echo: (input) => input },
			action_account_rate_limiter: limiter
		});
		await h.on_open();

		const send = (id: number) =>
			h.on_message({ jsonrpc: '2.0', method: 'echo', params: { value: 42 }, id });

		await send(1);
		await send(2);
		await send(3);

		assert.strictEqual(h.fake.sends.length, 3);
		for (const sent of h.fake.sends) {
			assert.strictEqual(parse_json(sent).error?.code, JSONRPC_ERROR_CODES.invalid_params);
		}
	});

	test('action without rate_limit is unaffected', async () => {
		const limiter = make_limiter(1);
		const h = await build_harness({
			handlers: { echo: (input) => input },
			action_account_rate_limiter: limiter
		});
		await h.on_open();

		const send = (id: number) =>
			h.on_message({ jsonrpc: '2.0', method: 'echo', params: { value: 'x' }, id });

		await send(1);
		await send(2);
		// echo_spec has no rate_limit declared — both succeed
		assert.strictEqual(h.fake.sends.length, 2);
		assert.strictEqual(parse_json(h.fake.sends[0]!).result?.value, 'x');
		assert.strictEqual(parse_json(h.fake.sends[1]!).result?.value, 'x');
	});
});

describe('register_action_ws inbound dispatch', () => {
	// `hold` runs until its signal aborts (answering 'cancelled') or the test
	// releases every held request (answering 'released'); `quick` answers at
	// once. So "in flight" is a state the test controls, not a race.
	const hold_spec: RequestResponseActionSpec = {
		method: 'hold',
		kind: 'request_response',
		initiator: 'frontend',
		auth: { account: 'required', actor: 'none' },
		side_effects: false,
		input: fuz_void,
		output: string,
		async: true,
		description: 'held until cancelled or released'
	};
	const quick_spec: RequestResponseActionSpec = {
		...hold_spec,
		method: 'quick',
		description: 'answers at once'
	};

	const build_inbound_harness = async (
		opts: {
			action_account_rate_limiter?: RateLimiter;
			rate_limited?: boolean;
			inbound_budget?: InboundBytesBudget;
		} = {}
	) => {
		let release_all!: () => void;
		const released = new Promise<void>((resolve) => {
			release_all = resolve;
		});
		const hold_handler = (_input: unknown, ctx: ActionContext): Promise<string> =>
			new Promise<string>((resolve) => {
				ctx.signal.addEventListener('abort', () => resolve('cancelled'), { once: true });
				void released.then(() => resolve('released'));
			});
		const rate_limit = opts.rate_limited ? ({ rate_limit: 'account' } as const) : {};
		const h = await build_harness({
			handlers: {},
			actions: [
				{ spec: { ...hold_spec, ...rate_limit }, handler: hold_handler },
				{ spec: { ...quick_spec, ...rate_limit }, handler: () => 'quick' }
			],
			action_account_rate_limiter: opts.action_account_rate_limiter,
			inbound_budget: opts.inbound_budget
		});
		await h.on_open();
		const request = (method: 'hold' | 'quick', id: string | number): Promise<void> =>
			h.on_message({ jsonrpc: '2.0', id, method });
		const cancel = (id: string | number): Promise<void> =>
			h.on_message({ jsonrpc: '2.0', method: 'cancel', params: { request_id: id } });
		const frames_for = (id: string | number): Array<any> =>
			h.fake.sends.map(parse_json).filter((frame) => frame.id === id);
		return { h, request, cancel, frames_for, release_all };
	};

	const assert_duplicate_refusal = (frame: any, id: string | number): void => {
		assert.strictEqual(frame.id, id);
		assert.deepStrictEqual(frame.error, {
			code: JSONRPC_ERROR_CODES.invalid_request,
			message: 'invalid request',
			data: { reason: ERROR_DUPLICATE_REQUEST_ID }
		});
	};

	test('a request reusing a live id is refused with that id and not dispatched', async () => {
		const { request, cancel, frames_for } = await build_inbound_harness();

		const first = request('hold', 7);
		await request('quick', 7);
		const refused = frames_for(7);
		assert.strictEqual(refused.length, 1, 'the duplicate is answered once, by the refusal');
		assert_duplicate_refusal(refused[0], 7);

		// the string '7' is another id (SameValueZero), so it dispatches
		await request('quick', '7');
		assert.strictEqual(frames_for('7')[0]?.result, 'quick');

		// the first request kept its cancel entry: a cancel for 7 reaches it
		await cancel(7);
		await first;
		const answered = frames_for(7);
		assert.strictEqual(answered.length, 2);
		assert.strictEqual(answered[1].result, 'cancelled');

		// answered, the id is free again
		await request('quick', 7);
		assert.strictEqual(frames_for(7)[2]?.result, 'quick');
	});

	test('a request answered with an error frees its id', async () => {
		const { h, frames_for } = await build_inbound_harness();
		// `hold` takes no input, so these params fail validation inside `perform_action`
		await h.on_message({ jsonrpc: '2.0', id: 9, method: 'hold', params: { unexpected: true } });
		const refused = frames_for(9);
		assert.strictEqual(refused.length, 1);
		assert.ok(refused[0].error, 'answered with an error');
		assert.notStrictEqual(refused[0].error.data?.reason, ERROR_DUPLICATE_REQUEST_ID);

		// answered, the id is free again — an error answer releases it like a result
		await h.on_message({ jsonrpc: '2.0', id: 9, method: 'quick' });
		assert.strictEqual(frames_for(9)[1]?.result, 'quick');
	});

	test('past the ceiling a request is shed with queue_overflow and the socket keeps serving', async () => {
		const { h, request, cancel, frames_for, release_all } = await build_inbound_harness();
		const held: Array<Promise<void>> = [];
		for (let n = 0; n < MAX_INBOUND_DISPATCHES_PER_CONNECTION; n++) {
			held.push(request('hold', n));
		}

		// a duplicate at the ceiling is refused as a duplicate — that check is first
		await request('hold', 0);
		assert_duplicate_refusal(frames_for(0)[0], 0);

		await request('quick', 'over');
		assert.deepStrictEqual(frames_for('over'), [
			{
				jsonrpc: '2.0',
				id: 'over',
				error: {
					code: JSONRPC_ERROR_CODES.queue_overflow,
					message: WS_INBOUND_DISPATCH_OVERFLOW_MESSAGE
				}
			}
		]);
		assert.strictEqual(
			WS_INBOUND_DISPATCH_OVERFLOW_MESSAGE,
			'too many concurrent requests on this connection',
			'the Rust twin literal'
		);
		assert.strictEqual(h.fake.closes.length, 0, 'shedding never closes the socket');

		// one completion frees one slot
		await cancel(0);
		await held[0];
		assert.strictEqual(frames_for(0)[1]?.result, 'cancelled');
		await request('quick', 'over');
		assert.strictEqual(frames_for('over')[1]?.result, 'quick');

		release_all();
		await Promise.all(held);
		for (let n = 1; n < MAX_INBOUND_DISPATCHES_PER_CONNECTION; n++) {
			assert.strictEqual(frames_for(n)[0]?.result, 'released', `request ${n}`);
		}
	});

	test('the ceiling admits exactly its value', async () => {
		const { request, frames_for } = await build_inbound_harness();
		for (let n = 0; n < MAX_INBOUND_DISPATCHES_PER_CONNECTION - 1; n++) {
			void request('hold', n);
		}
		// the last slot dispatches
		await request('quick', 'last');
		assert.strictEqual(frames_for('last')[0]?.result, 'quick');
		// filled, the next is shed
		void request('hold', 'held');
		await request('quick', 'shed');
		assert.strictEqual(frames_for('shed')[0]?.error?.code, JSONRPC_ERROR_CODES.queue_overflow);
	});

	test('neither refusal charges the action rate limiter', async () => {
		const limiter = new RateLimiter({
			max_attempts: MAX_INBOUND_DISPATCHES_PER_CONNECTION + 1,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: null
		});
		const { request, cancel, frames_for, release_all } = await build_inbound_harness({
			action_account_rate_limiter: limiter,
			rate_limited: true
		});
		const held: Array<Promise<void>> = [];
		for (let n = 0; n < MAX_INBOUND_DISPATCHES_PER_CONNECTION; n++) {
			held.push(request('hold', n));
		}
		// refused, uncharged: a duplicate and an overflow
		await request('hold', 0);
		await request('quick', 'over');
		assert_duplicate_refusal(frames_for(0)[0], 0);
		assert.strictEqual(frames_for('over')[0]?.error?.code, JSONRPC_ERROR_CODES.queue_overflow);

		await cancel(0);
		await held[0];
		// the budget's last attempt — rate_limited had either refusal been charged
		await request('quick', 'last');
		assert.strictEqual(frames_for('last')[0]?.result, 'quick');

		release_all();
		await Promise.all(held);
	});

	/**
	 * A request for `method` padded with whitespace to `size` UTF-8 bytes, and
	 * its charge: the object, the `jsonrpc` key and value, the `id` key and
	 * value, the `method` key and value — seven tokens.
	 */
	const padded = (
		method: 'hold' | 'quick',
		id: number,
		size: number
	): { text: string; charge: number } => {
		const bare = `{"jsonrpc":"2.0","id":${id},"method":"${method}"}`;
		return {
			text: bare.slice(0, -1) + ' '.repeat(size - bare.length) + '}',
			charge: inbound_charge(size, 7)
		};
	};

	test('a frame past the token cap is answered parse_error unparsed', async () => {
		const { h } = await build_inbound_harness();
		await h.on_message(
			`{"jsonrpc":"2.0","id":1,"method":"quick","params":{"x":[${Array(MAX_JSON_TOKENS)
				.fill('0')
				.join(',')}]}}`
		);
		assert.deepStrictEqual(parse_json(h.fake.sends.at(-1)!), {
			jsonrpc: '2.0',
			id: null,
			error: { code: JSONRPC_ERROR_CODES.parse_error, message: 'parse error' }
		});
		assert.strictEqual(h.fake.closes.length, 0);
	});

	test('past the socket byte budget a request is shed with queue_overflow, and completion credits it', async () => {
		const budget = new InboundBytesBudget();
		const { h, cancel, frames_for, release_all } = await build_inbound_harness({
			inbound_budget: budget
		});
		const size = Math.floor(DEFAULT_WS_MAX_MESSAGE_BYTES * 0.95);
		const { charge } = padded('hold', 0, size);
		const socket_budget = inbound_bytes_budget_per_connection(DEFAULT_WS_MAX_MESSAGE_BYTES);
		assert.strictEqual(socket_budget, INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN);
		const fits = Math.floor(socket_budget / charge);
		const held: Array<Promise<void>> = [];
		for (let n = 0; n < fits; n++) held.push(h.on_message(padded('hold', n, size).text));
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS - fits * charge);

		await h.on_message(padded('quick', fits, size).text);
		assert.deepStrictEqual(frames_for(fits), [
			{
				jsonrpc: '2.0',
				id: fits,
				error: {
					code: JSONRPC_ERROR_CODES.queue_overflow,
					message: WS_INBOUND_CONNECTION_BYTES_OVERFLOW_MESSAGE
				}
			}
		]);
		assert.strictEqual(
			WS_INBOUND_CONNECTION_BYTES_OVERFLOW_MESSAGE,
			'too many request bytes in flight on this connection',
			'the Rust twin literal'
		);
		assert.strictEqual(h.fake.closes.length, 0, 'shedding never closes the socket');
		// the shed charged nothing
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS - fits * charge);
		// a small request still fits beside them
		await h.on_message({ jsonrpc: '2.0', id: 'small', method: 'quick' });
		assert.strictEqual(frames_for('small')[0]?.result, 'quick');

		// a cancelled request is credited back, so the same request fits now
		await cancel(0);
		await held[0];
		await h.on_message(padded('quick', fits, size).text);
		assert.strictEqual(frames_for(fits)[1]?.result, 'quick');

		release_all();
		await Promise.all(held);
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});

	test('past the server byte budget a request is shed with queue_overflow, and completion releases it', async () => {
		const budget = new InboundBytesBudget();
		const small = padded('hold', 0, 100);
		// leave room for exactly two requests
		const hog = budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS - 2 * small.charge);
		assert.ok(hog);
		const { h, frames_for, release_all } = await build_inbound_harness({
			inbound_budget: budget
		});
		const held = [
			h.on_message(padded('hold', 0, 100).text),
			h.on_message(padded('hold', 1, 100).text)
		];
		assert.strictEqual(budget.available, 0);
		await h.on_message(padded('quick', 2, 100).text);
		assert.deepStrictEqual(frames_for(2), [
			{
				jsonrpc: '2.0',
				id: 2,
				error: {
					code: JSONRPC_ERROR_CODES.queue_overflow,
					message: WS_INBOUND_PROCESS_BYTES_OVERFLOW_MESSAGE
				}
			}
		]);
		assert.strictEqual(
			WS_INBOUND_PROCESS_BYTES_OVERFLOW_MESSAGE,
			'too many request bytes in flight on this server',
			'the Rust twin literal'
		);
		// over the budget, an unknown method is shed too — the charge comes first
		await h.on_message(padded('quick', 3, 100).text.replace('"quick"', '"nope!"'));
		assert.strictEqual(frames_for(3)[0]?.error?.code, JSONRPC_ERROR_CODES.queue_overflow);
		assert.strictEqual(h.fake.closes.length, 0);

		release_all();
		await Promise.all(held);
		assert.strictEqual(budget.available, 2 * small.charge);
		hog.release();
		// an unknown method's charge is credited at once
		await h.on_message({ jsonrpc: '2.0', id: 4, method: 'nope' });
		assert.strictEqual(frames_for(4)[0]?.error?.code, JSONRPC_ERROR_CODES.method_not_found);
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});

	test('a socket that closes credits what its requests held', async () => {
		const budget = new InboundBytesBudget();
		const { h } = await build_inbound_harness({ inbound_budget: budget });
		const held = [
			h.on_message(padded('hold', 0, 500).text),
			h.on_message(padded('hold', 1, 500).text)
		];
		assert.isBelow(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
		await h.on_close();
		await Promise.all(held);
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});
});
