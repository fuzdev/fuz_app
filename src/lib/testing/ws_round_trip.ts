import './assert_dev_env.ts';

/**
 * In-process test helpers for WebSocket JSON-RPC round-trips.
 *
 * `create_ws_test_harness` drives `register_action_ws` without an HTTP server:
 * give it actions, and each `connect()` answers a `WsClient`, the interface the
 * cross-process `testing/transports/ws_transport.ts` implements too. The
 * predicates and frame types for its messages are in
 * `testing/transports/ws_client.ts`. The other exports are the pieces for a test
 * that drives a socket by hand.
 *
 * A harness frame goes through the dispatcher's per-action auth, input validation,
 * and handler, and the `ConnectionRegistry` that sends and closes. What doesn't
 * run includes the wire upgrade and its route's guards, the re-read of the credential
 * at admission, the live authorization phase, the role snapshot reconfirm before a
 * commit, and the rate limiters.
 *
 * @module
 */

import type { Context, Hono } from 'hono';
import {
	WSContext,
	createWSMessageEvent,
	type UpgradeWebSocket,
	type WSContextInit,
	type WSEvents
} from 'hono/ws';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { create_uuid, type Uuid } from '../primitive_schemas.ts';

import type { Action } from '../actions/action_types.ts';
import { register_action_ws, type RegisterActionWsOptions } from '../actions/register_action_ws.ts';
import { create_stub_db } from './stubs.ts';
import { ConnectionRegistry } from '../actions/connection_registry.ts';
import { REQUEST_CONTEXT_KEY, type RequestContext } from '../auth/request_context.ts';
import {
	RESOLVED_AUTH_KEY,
	TEST_CONTEXT_PRESET,
	TEST_CONTEXT_PRESET_KEY
} from '../hono_context.ts';
import { create_test_resolved_auth } from './resolved_auth.ts';
import type { BuiltinCredentialType } from '../auth/credential_type_schema.ts';
import { create_test_context } from './entities.ts';
import {
	create_ws_waiters,
	deliver_inbound,
	request_over_ws_client,
	type WsClient,
	type WsRequestResponder
} from './transports/ws_client.ts';
import { InboundBytesBudget } from '../http/inbound_budget.ts';

// ---------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------

/**
 * The runtime socket behind a `FakeWs` — what `WSContext.raw` exposes, shaped
 * like Node's `ws`: a `bufferedAmount` the outbound writer reads for
 * backpressure, and a `terminate` it cuts a stalled socket with.
 */
export interface FakeWsSocket {
	/**
	 * Bytes "handed to the socket and not yet written". Grows by each sent
	 * frame's UTF-8 length while `stalled`; set it (e.g. to `0`) to model the
	 * client reading.
	 */
	bufferedAmount: number;
	/** While `true`, sent frames stay in `bufferedAmount` — a client that is not reading. */
	stalled: boolean;
	/** Whether `terminate` was called, cutting the socket with no close frame. */
	terminated: boolean;
	/** Sets `terminated` and empties `bufferedAmount`. */
	terminate: () => void;
}

/**
 * A `WSContext` paired with capture arrays. Use `sends` to assert on
 * outgoing frames; use `closes` to assert on revocation / close; use
 * `socket` to model a client that stopped reading and to assert on a cut.
 */
export interface FakeWs {
	ws: WSContext;
	sends: Array<string>;
	closes: Array<{ code?: number; reason?: string }>;
	/** The fake runtime socket (`ws.raw`). */
	socket: FakeWsSocket;
}

export interface CreateFakeWsOptions {
	/** Start with the client not reading (`FakeWsSocket.stalled`). */
	stalled?: boolean;
}

const fake_ws_text_encoder = new TextEncoder();

/**
 * Build a real `WSContext` backed by in-memory `send`/`close` capture. `sends`
 * holds each text frame unparsed, and `'<binary>'` for a binary one. A send after
 * the close is recorded too.
 *
 * `readyState` reads `1` (open) until the socket is closed (`2`) or
 * terminated (`3`).
 */
export const create_fake_ws = (options?: CreateFakeWsOptions): FakeWs => {
	const sends: Array<string> = [];
	const closes: Array<{ code?: number; reason?: string }> = [];
	const socket: FakeWsSocket = {
		bufferedAmount: 0,
		stalled: options?.stalled ?? false,
		terminated: false,
		terminate: () => {
			socket.terminated = true;
			socket.bufferedAmount = 0;
		}
	};
	const init: WSContextInit = {
		send: (data) => {
			const text = typeof data === 'string' ? data : '<binary>';
			sends.push(text);
			if (socket.stalled) socket.bufferedAmount += fake_ws_text_encoder.encode(text).byteLength;
		},
		close: (code, reason) => {
			closes.push({ code, reason });
			// a close frame is a few bytes behind whatever is still unwritten
			if (socket.stalled) socket.bufferedAmount += 2;
		},
		raw: socket,
		get readyState() {
			return socket.terminated ? 3 : closes.length > 0 ? 2 : 1;
		}
	};
	return { ws: new WSContext(init), sends, closes, socket };
};

export interface FakeHonoContextOptions {
	credential_type: BuiltinCredentialType;
	/** A single role to grant via `create_test_context`. */
	role?: string;
	/**
	 * The raw session token a `session` credential carries. Ignored for others.
	 *
	 * @default 's1'
	 */
	auth_session_id?: string;
	/** The `api_token` credential's token id, a fresh uuid when omitted. */
	api_token_id?: string;
	/**
	 * Override the `RequestContext` outright (for multi-role or custom
	 * account/actor fixtures). Takes precedence over `role`.
	 */
	request_context?: RequestContext;
}

/**
 * Build a fake Hono `Context` exposing the auth values the dispatcher
 * reads via `c.get(...)` — the `ResolvedAuth` the production auth middleware
 * sets (its session hash the key a session connection is registered under)
 * and a preset `RequestContext`. It has no other member of a Hono context.
 */
export const create_fake_hono_context = (opts: FakeHonoContextOptions): Context => {
	const request_context =
		opts.request_context ?? create_test_context(opts.role ? [{ role: opts.role }] : []);
	const auth_session_id =
		opts.credential_type === 'session' ? (opts.auth_session_id ?? 's1') : null;
	const vars: Record<string, unknown> = {
		[REQUEST_CONTEXT_KEY]: request_context,
		[RESOLVED_AUTH_KEY]: create_test_resolved_auth({
			credential_type: opts.credential_type,
			account: request_context.account,
			session_id: auth_session_id ?? undefined,
			api_token_id: opts.api_token_id
		}),
		auth_session_id,
		[TEST_CONTEXT_PRESET_KEY]: TEST_CONTEXT_PRESET
	};
	return {
		get: (key: string) => vars[key]
	} as unknown as Context;
};

/** One upgrade that reached a `create_stub_upgrade` route. */
export interface StubUpgradeRecord {
	/** The request's real Hono `Context`, with every value the app's middleware set. */
	c: Context;
	/** The events factory of the endpoint the upgrade reached. */
	create_events: (c: Context) => WSEvents | Promise<WSEvents>;
}

export interface StubUpgrade {
	upgradeWebSocket: UpgradeWebSocket;
	/**
	 * The events factory of the most recently mounted endpoint, for tests
	 * that build events from a hand-made context. Throws when no endpoint
	 * was mounted.
	 */
	get_create_events: () => (c: Context) => WSEvents | Promise<WSEvents>;
	/**
	 * Every upgrade request that reached a stub route, in arrival order —
	 * what `app.request(path, {headers: {upgrade: 'websocket', ...}})`
	 * leaves behind once the app's middleware passed it. Build the socket's
	 * events with `record.create_events(record.c)`.
	 */
	upgrades: ReadonlyArray<StubUpgradeRecord>;
}

/**
 * Build a fake `upgradeWebSocket` that stands in for a runtime adapter's.
 *
 * Like the real adapters, the middleware it returns passes a request
 * without an `Upgrade: websocket` header to `next()`. An upgrade request
 * is recorded in `upgrades` — its real `Context` and the endpoint's events
 * factory — and answered `200` with no body (a `Response` cannot carry the
 * `101` an adapter answers). No socket is opened: tests drive the recorded
 * factory, so an upgrade sent through `app.request` exercises the app's
 * whole middleware chain — origin, session or bearer, client IP — before
 * the dispatcher sees it.
 */
export const create_stub_upgrade = (): StubUpgrade => {
	let captured: ((c: Context) => WSEvents | Promise<WSEvents>) | null = null;
	const upgrades: Array<StubUpgradeRecord> = [];
	const upgradeWebSocket = ((create_events: (c: Context) => WSEvents | Promise<WSEvents>) => {
		captured = create_events;
		return async (c: Context, next: () => Promise<void>) => {
			if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
				await next();
				return;
			}
			upgrades.push({ c, create_events });
			return new Response(null, { status: 200 });
		};
	}) as unknown as UpgradeWebSocket;
	return {
		upgradeWebSocket,
		get_create_events: () => {
			if (!captured) throw new Error('upgradeWebSocket was not called');
			return captured;
		},
		upgrades
	};
};

/**
 * Call an `onMessage` handler and wait for its dispatch to finish (auth,
 * validation, handler, send). Hono types the handler as returning `void`, while
 * the one `register_action_ws` makes returns a promise.
 */
export const dispatch_ws_message = async (
	on_message: NonNullable<WSEvents['onMessage']>,
	event: MessageEvent,
	ws: WSContext
): Promise<void> => {
	// eslint-disable-next-line @typescript-eslint/no-confusing-void-expression
	const result: unknown = on_message(event, ws);
	if (result instanceof Promise) await result;
};

// ---------------------------------------------------------------------
// High-level harness — specs + handlers → connect() → WsClient.
// ---------------------------------------------------------------------

/** Auth identity for a mock connection. */
export interface WsConnectIdentity {
	/** A fresh uuid for each call when omitted. */
	account_id?: Uuid;
	/**
	 * Keeper actions require `'daemon_token'`.
	 *
	 * @default 'session'
	 */
	credential_type?: BuiltinCredentialType;
	/**
	 * The raw session token of a `session` connection, any string, or a fresh uuid
	 * when omitted. The connection is registered under
	 * `hash_session_token(session_id)`.
	 */
	session_id?: string;
	/** Api token id of an `api_token` connection. Defaults to a fresh uuid; ignored for other credentials. */
	api_token_id?: string;
	/** Roles to grant via active role_grants. Pass `[ROLE_KEEPER]` for keeper actions. */
	roles?: Array<string>;
}

export interface CreateWsTestHarnessOptions {
	/**
	 * The endpoint's actions, as `register_action_ws` takes them. Spread
	 * `protocol_actions` in for a test that sends a `heartbeat` or `peer/ping`.
	 */
	actions: ReadonlyArray<Action>;
	/** Pass a pre-created registry to share with a broadcast API. */
	registry?: ConnectionRegistry;
	/**
	 * As `RegisterActionWsOptions.receive_timeout`, but off unless set, so a silent
	 * test socket stays open.
	 *
	 * @default null
	 */
	receive_timeout?: RegisterActionWsOptions['receive_timeout'];
	/** A silent logger when omitted. */
	log?: Logger;
	on_socket_open?: RegisterActionWsOptions['on_socket_open'];
	on_socket_close?: RegisterActionWsOptions['on_socket_close'];
	/**
	 * Answers each request the server sends a client, such as a `peer/ping` sent
	 * through `ConnectionRegistry.request_connection`. With it, those requests don't
	 * appear in `messages`. Without it they do, and go unanswered.
	 *
	 * Its reply reaches the server only once `on_socket_open` has returned, so a
	 * hook that awaits a request to its own connection gets none
	 * (`RegisterActionWsOptions.on_socket_open`).
	 */
	on_request?: WsRequestResponder;
}

export interface WsTestHarness {
	registry: ConnectionRegistry;
	/**
	 * Open a mock connection. Resolves once the registry has admitted it and
	 * `on_socket_open` has finished, so a broadcast sent right after reaches it.
	 *
	 * An `on_socket_open` that throws doesn't reject it: the client comes back closed
	 * (`WsClient.close_code` is `WS_CLOSE_INTERNAL_ERROR`).
	 */
	connect: (identity?: WsConnectIdentity) => Promise<WsClient>;
}

/** Build a `RequestContext` with a fresh actor holding a global role grant for each role. */
const build_multi_role_request_context = (
	account_id: Uuid,
	roles: ReadonlyArray<string>
): RequestContext => {
	const actor_id = create_uuid();
	const now = new Date().toISOString();
	return {
		account: {
			id: account_id,
			username: 'ws-test'
		},
		actor: {
			id: actor_id,
			account_id,
			name: 'ws-test',
			created_at: now,
			updated_at: null,
			updated_by: null,
			deleted_at: null,
			deleted_by: null
		},
		role_grants: roles.map((role) => ({
			id: create_uuid(),
			actor_id,
			role,
			scope_kind: null,
			scope_id: null,
			created_at: now,
			expires_at: null,
			revoked_at: null,
			revoked_by: null,
			revoked_reason: null,
			granted_by: null,
			source_offer_id: null
		}))
	};
};

/**
 * Create a harness over a WebSocket endpoint serving `options.actions`. Handlers
 * get a stub database (`create_stub_db`), whose queries answer no rows.
 */
export const create_ws_test_harness = (options: CreateWsTestHarnessOptions): WsTestHarness => {
	const {
		actions,
		registry = new ConnectionRegistry(),
		receive_timeout = null,
		log = new Logger('[ws-test]', { level: 'off' }),
		on_socket_open,
		on_socket_close,
		on_request
	} = options;

	const stub = create_stub_upgrade();

	// Minimal Hono stub — `register_action_ws` only needs `.get(path, handler)`.
	const stub_app = { get: () => stub_app } as unknown as Hono;

	// the preset request contexts skip the live authorization phase, so no
	// auth query needs a row
	const stub_db = create_stub_db();

	register_action_ws({
		// a role snapshot refusal isn't recorded here
		record_role_snapshot_refusal: null,
		inbound_budget: new InboundBytesBudget(),
		path: '/test/ws',
		app: stub_app,
		upgradeWebSocket: stub.upgradeWebSocket,
		// the harness drives the captured events factory directly, so the
		// route's guards — origin first — never run
		allowed_origins: [],
		actions,
		db: stub_db,
		registry,
		// the harness drives the dispatcher against a stub db — no revocation
		// handler runs here, so there is no closer to reach this registry
		connection_closer: null,
		// the harness has no shutdown to drain a frame's flush for — each
		// message's flush is awaited before its dispatch settles
		request_tracker: null,
		receive_timeout,
		log,
		on_socket_open,
		on_socket_close,
		// the harness drives per-message dispatch, not throttling — the
		// assembled-app tests cover the limiters `create_app_server` threads
		action_ip_rate_limiter: null,
		action_account_rate_limiter: null,
		action_mutation_rate_limiter: null,
		action_method_rate_limiters: new Map(),
		// the harness's one registry is every socket a handler's notification
		// can reach
		notification_sender: registry
	});

	const events_factory = stub.get_create_events();

	const connect = async (identity: WsConnectIdentity = {}): Promise<WsClient> => {
		const account_id = identity.account_id ?? create_uuid();
		const credential_type = identity.credential_type ?? 'session';
		const session_id = identity.session_id ?? create_uuid();
		const roles = identity.roles ?? [];

		const request_context = build_multi_role_request_context(account_id, roles);
		const ctx_store = new Map<string, unknown>([
			[REQUEST_CONTEXT_KEY, request_context],
			[
				RESOLVED_AUTH_KEY,
				create_test_resolved_auth({
					credential_type,
					account: request_context.account,
					session_id,
					api_token_id: identity.api_token_id
				})
			],
			['auth_session_id', session_id],
			[TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET]
		]);
		const fake_c = {
			get: (key: string) => ctx_store.get(key)
		} as unknown as Context;

		// The close waiters are resolved by the `WSContext.close` callback
		// below (`resolve_close`), so `wait_for_close` resolves
		// whether the dispatcher (e.g. an auth-guard revocation) or the
		// test closed the socket.
		let is_closed = false;
		const { received, waiters, wait_for, wait_for_close, resolve_close } = create_ws_waiters(
			() => is_closed
		);
		let close_code: number | null = null;
		let close_reason: string | null = null;

		// Captured in `ws.close` below; `client.close(...)` returns it so
		// tests can await async `on_socket_close` cleanup.
		let close_pending: Promise<void> | null = null;

		const send_impl = async (message: unknown): Promise<void> => {
			if (is_closed) throw new Error('send after close');
			const message_event = createWSMessageEvent(JSON.stringify(message));
			// `onMessage` is typed as returning void by Hono, but
			// `register_action_ws` implements it as async — cast so
			// tests await the full dispatch (auth, validation,
			// handler, send).
			await (events.onMessage?.(message_event, ws) as Promise<void> | void);
		};

		// The responder's reply takes the path of any other client send, from the
		// first frame `on_socket_open` sends. One that settles after the socket
		// closed is dropped, as `create_ws_transport` drops it.
		const reply_to_server = (message: unknown): void => {
			if (!is_closed) void send_impl(message);
		};

		// Real WSContext backed by test-owned send/close. Parsing is done
		// on receive so tests can assert against structured messages.
		const ws = new WSContext({
			readyState: 1,
			send: (data) => {
				if (is_closed) return;
				const parsed: unknown = typeof data === 'string' ? JSON.parse(data) : data;
				deliver_inbound(parsed, received, waiters, on_request, reply_to_server);
			},
			close: (code, reason) => {
				if (is_closed) return;
				is_closed = true;
				close_code = code ?? 1000;
				close_reason = reason ?? '';
				resolve_close();
				const close_event = new Event('close') as CloseEvent;
				Object.defineProperties(close_event, {
					code: { value: code ?? 1000, writable: false },
					reason: { value: reason ?? '', writable: false },
					wasClean: { value: true, writable: false }
				});
				close_pending = (async () => {
					// onClose is typed as `void` by Hono but `register_action_ws`
					// returns a promise when `on_socket_close` does async cleanup.
					await (events.onClose?.(close_event, ws) as Promise<void> | void);
				})();
			}
		});

		// Resolve the (possibly async) events factory and fire onOpen
		// before returning the client.
		const factory_result = events_factory(fake_c);
		const events = await Promise.resolve(factory_result);
		// onOpen is typed as `void` by Hono but `register_action_ws`
		// returns a promise when `on_socket_open` does async bootstrap.
		await (events.onOpen?.(new Event('open'), ws) as Promise<void> | void);

		return {
			get messages() {
				return received;
			},
			send: send_impl,
			request: (method, params, options) =>
				request_over_ws_client({ send: send_impl, wait_for }, method, params, options),
			async close(code, reason) {
				if (!is_closed) ws.close(code, reason);
				if (close_pending) await close_pending;
			},
			get close_code() {
				return close_code;
			},
			get close_reason() {
				return close_reason;
			},
			wait_for,
			wait_for_close
		};
	};

	return { registry, connect };
};
