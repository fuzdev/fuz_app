/**
 * Tests for a `register_action_ws` socket's lifecycle — the open and close
 * hooks, self-revocation (reply before close), the drop of every frame on a
 * socket the server closed, and the frame queue while a socket is opening.
 *
 * @module
 */

import { describe, assert, test, vi } from 'vitest';
import { Hono } from 'hono';
import { WSContext } from 'hono/ws';
import { boolean, object, parse_or_throw, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { wait } from '@fuzdev/fuz_util/async.ts';

import { register_action_ws } from '#lib/actions/register_action_ws.ts';
import { noop_notification_sender } from '#lib/actions/notification_sender.ts';
import {
	PRE_ADMISSION_QUEUE_BYTES_FACTOR,
	type SocketOpenContext
} from '#lib/actions/ws_socket_session.ts';
import type { ActionContext } from '#lib/actions/action_types.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import {
	WS_CLOSE_CONNECTION_LIMIT,
	WS_CLOSE_CONNECTION_UNREGISTERED_REASON,
	WS_CLOSE_INTERNAL_ERROR,
	WS_CLOSE_MESSAGE_TOO_BIG,
	WS_CLOSE_POLICY_VIOLATION,
	WS_CLOSE_PRE_ADMISSION_OVERFLOW_REASON,
	WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT,
	WS_CLOSE_SESSION_REVOKED
} from '#lib/actions/transports.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import { Db, no_nested_transaction } from '#lib/db/db.ts';
import { create_test_audit_event } from '#lib/testing/entities.ts';
import { create_revocation_guard, queue_connection_close } from '#lib/actions/connection_closer.ts';
import { SessionId } from '#lib/auth/account_schema.ts';
import { create_audit_emitter } from '#lib/auth/audit_emitter.ts';
import type { AuditLogEvent } from '#lib/auth/audit_log_schema.ts';
import { hash_session_token } from '#lib/auth/session_queries.ts';
import {
	create_fake_hono_context,
	create_fake_ws,
	create_stub_upgrade,
	dispatch_ws_message,
	type FakeWs
} from '#lib/testing/ws_round_trip.ts';

import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import {
	echo_spec,
	build_harness,
	parse_json,
	type Harness
} from './register_action_ws_test_helpers.ts';

const log = new Logger('test', { level: 'off' });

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
		await wait();
		assert.deepStrictEqual(handled, [], 'nothing dispatches while the hook runs');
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
