/**
 * Frontend WebSocket client — portable, Svelte-reactive, implements `WebsocketConnection`.
 *
 * Plain class with `$state` runes (no Cell inheritance, no app coupling).
 * Drop into any SvelteKit frontend as the underlying connection for
 * `FrontendWebsocketTransport`. Handles auto-reconnect with exponential
 * backoff, respects `WS_CLOSE_SESSION_REVOKED` (no reconnect loop after the
 * server revokes auth), `WS_CLOSE_CONNECTION_LIMIT` (no reconnect after the
 * server closes this socket to admit a newer one — closed until the user
 * acts), and `WS_CLOSE_PERMISSION_REVOKED` (no reconnect after the account
 * lost the role the endpoint requires — closed until the user acts), exposes
 * reactive status for UI indicators, and ships three
 * correctness primitives default-on:
 *
 * - `FrontendWebsocketClient.request` — promise-based JSON-RPC with
 *   auto-assigned ids and a pending-id map. Intercepts responses on the
 *   message path so request/response correlation is transport-level rather
 *   than re-invented per consumer.
 * - **Durable queue** — `request()` calls made while disconnected buffer up
 *   to `DEFAULT_QUEUE_MAX_SIZE` requests and flush on reopen. Overflow
 *   rejects with `queue_overflow`. Raw `FrontendWebsocketClient.send`
 *   is drop-on-disconnect (fire-and-forget notifications want that).
 * - **Activity-aware heartbeat** — a shared `heartbeat` request fires when
 *   either direction has been idle for the interval; receive-silence past
 *   the receive timeout (`DEFAULT_HEARTBEAT_RECEIVE_TIMEOUT`, never less
 *   than `HEARTBEAT_RECEIVE_TIMEOUT_MIN_FACTOR` × the interval) closes with
 *   `WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT` and lets auto-reconnect pick back up.
 *
 * @module
 */

import { BROWSER } from 'esm-env';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { AsyncStatus } from '@fuzdev/fuz_util/async.ts';

import {
	JSONRPC_VERSION,
	is_jsonrpc_error_code,
	type JsonrpcErrorCode,
	type JsonrpcRequestId
} from '../http/jsonrpc.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError, jsonrpc_errors } from '../http/jsonrpc_errors.ts';
import {
	WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT,
	WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT_REASON,
	WS_CLOSE_CONNECTION_LIMIT,
	WS_CLOSE_PERMISSION_REVOKED,
	WS_CLOSE_SESSION_REVOKED
} from './transports.ts';
import { cancel_action_spec } from './cancel.ts';
import { heartbeat_action_spec } from './heartbeat.ts';
import type { WebsocketConnection } from './transports_ws.ts';

/** Default WebSocket close code (normal closure). */
export const DEFAULT_CLOSE_CODE = 1000;

/** Base reconnect delay in ms. */
export const DEFAULT_RECONNECT_DELAY = 1000;
/** Max reconnect delay in ms (cap on exponential backoff). */
export const DEFAULT_RECONNECT_DELAY_MAX = 10000;
/** Exponential backoff factor: delay = base * factor^(attempt-1). */
export const DEFAULT_BACKOFF_FACTOR = 1.5;
/** Idle interval before sending a heartbeat (ms). */
export const DEFAULT_HEARTBEAT_INTERVAL = 30_000;
/**
 * Max receive silence before closing with `WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT`
 * (ms), for intervals up to half of it — see `resolve_heartbeat_receive_timeout`.
 */
export const DEFAULT_HEARTBEAT_RECEIVE_TIMEOUT = 60_000;
/**
 * Minimum ratio of the heartbeat receive timeout to the heartbeat interval.
 *
 * A heartbeat goes out once a direction has been idle for `interval`, and the
 * check runs every `interval / 2`, so on an idle socket it can leave up to
 * 1.5 × `interval` after the last receive — and its response needs a round
 * trip on top. A receive timeout under 2 × `interval` can close a healthy
 * idle socket before its heartbeat is answered, so it's clamped up to this.
 */
export const HEARTBEAT_RECEIVE_TIMEOUT_MIN_FACTOR = 2;

/**
 * Whether a browser's `WebSocket.close` accepts `code`: 1000 or 3000–4999
 * (the WebSockets Standard's `close()` steps throw `InvalidAccessError`
 * otherwise). Non-integers are refused too: WebIDL would round them, and
 * `last_close_code` would then differ from the code the server received.
 */
const is_client_close_code = (code: number): boolean =>
	Number.isInteger(code) && (code === DEFAULT_CLOSE_CODE || (code >= 3000 && code <= 4999));

const is_serializable = (value: unknown): boolean => {
	try {
		JSON.stringify(value);
		return true;
	} catch {
		return false;
	}
};

/**
 * Resolve the effective heartbeat receive timeout for `interval`: the given
 * `receive_timeout` (or `DEFAULT_HEARTBEAT_RECEIVE_TIMEOUT`), raised to at
 * least `HEARTBEAT_RECEIVE_TIMEOUT_MIN_FACTOR` × `interval`.
 *
 * @param interval - heartbeat idle interval in ms
 * @param receive_timeout - requested receive timeout in ms
 * @returns the receive timeout in ms the client enforces
 */
export const resolve_heartbeat_receive_timeout = (
	interval: number,
	receive_timeout: number = DEFAULT_HEARTBEAT_RECEIVE_TIMEOUT
): number => Math.max(receive_timeout, interval * HEARTBEAT_RECEIVE_TIMEOUT_MIN_FACTOR);
/** Default bound on buffered requests while disconnected. Overflow rejects. */
export const DEFAULT_QUEUE_MAX_SIZE = 100;

/**
 * Client-side WebSocket status.
 *
 * - `initial` — never connected; `connect()` has not been called.
 * - `connecting` — WebSocket `readyState === CONNECTING`.
 * - `connected` — WebSocket `readyState === OPEN`.
 * - `reconnecting` — close fired; waiting out backoff before next attempt.
 * - `closed` — socket is not open, and nothing is scheduled to reopen it.
 *   Terminal only when `revoked` is `true`; otherwise `connect()` reopens,
 *   including after a `superseded` or permission-revoked close.
 */
export type SocketStatus = 'initial' | 'connecting' | 'connected' | 'reconnecting' | 'closed';

export type SocketMessageHandler = (event: MessageEvent) => void;
export type SocketErrorHandler = (event: Event) => void;

export interface FrontendWebsocketReconnectOptions {
	/** Base reconnect delay in ms. Defaults to 1000. */
	delay?: number;
	/** Max reconnect delay in ms (cap on exponential backoff). Defaults to 10000. */
	delay_max?: number;
	/** Exponential backoff factor. Defaults to 1.5. */
	factor?: number;
}

export interface FrontendWebsocketHeartbeatOptions {
	/**
	 * Idle duration (ms) after which a heartbeat is sent — when either nothing
	 * has been sent or nothing has been received for this long, so both ends'
	 * silence detectors stay fed. Traffic in both directions defers it, so
	 * chatty connections never emit extras. Defaults to
	 * `DEFAULT_HEARTBEAT_INTERVAL`.
	 */
	interval?: number;
	/**
	 * Receive-silence (ms) after which the client closes the socket with
	 * `WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT`, letting auto-reconnect kick
	 * in. Defaults to `DEFAULT_HEARTBEAT_RECEIVE_TIMEOUT`; either way it's
	 * raised to at least `HEARTBEAT_RECEIVE_TIMEOUT_MIN_FACTOR` × `interval`
	 * (see `resolve_heartbeat_receive_timeout`), so a long `interval` alone
	 * is safe.
	 */
	receive_timeout?: number;
}

export interface FrontendWebsocketQueueOptions {
	/**
	 * Maximum number of requests held while the socket is disconnected.
	 * Enqueue past this rejects the new call with a `queue_overflow` error.
	 * Defaults to `DEFAULT_QUEUE_MAX_SIZE`.
	 */
	max_size?: number;
}

export interface FrontendWebsocketClientOptions {
	/**
	 * Auto-reconnect policy. `false` disables reconnect entirely; `true` or
	 * omit for default timing; pass an object to customize.
	 */
	reconnect?: boolean | FrontendWebsocketReconnectOptions | null;
	/**
	 * Activity-aware heartbeat. `true`/`null`/omit for defaults; `false` disables
	 * the timer entirely (only do this if the server side is also running
	 * without heartbeat); pass an object to tune `interval` / `receive_timeout`.
	 */
	heartbeat?: boolean | FrontendWebsocketHeartbeatOptions | null;
	/**
	 * Durable queue for `FrontendWebsocketClient.request`. `true` or omit
	 * for defaults; `false` disables buffering (requests while disconnected
	 * reject immediately). Raw `FrontendWebsocketClient.send` is never
	 * queued — use `request()` for RPC semantics.
	 */
	queue?: boolean | FrontendWebsocketQueueOptions;
	/** Optional logger for diagnostic messages. */
	log?: Logger | null;
}

/** Internal — tracks a request whose promise is still unsettled. */
interface PendingRequest {
	method: string;
	resolve: (result: unknown) => void;
	reject: (error: ThrownJsonrpcError) => void;
	signal: AbortSignal | null;
	signal_handler: (() => void) | null;
}

/** Internal — tracks a request whose frame hasn't been written to the socket yet. */
interface QueuedRequest extends PendingRequest {
	id: JsonrpcRequestId;
	frame: { jsonrpc: string; id: JsonrpcRequestId; method: string; params?: unknown };
}

/** Internal — a dropped socket's late-close listener (`#handle_late_close`). */
interface LateWatch {
	readonly listener: (event: CloseEvent) => void;
	/** Whether a supersede on the socket is still heeded. */
	supersede: boolean;
}

/** Internal — how `#teardown` drops the current socket. */
interface TeardownOptions {
	readonly watch_late?: boolean;
	readonly reject_pending?: boolean;
}

/**
 * Reactive WebSocket client implementing `WebsocketConnection`.
 *
 * Construct with a URL and optional config; call `connect()` to open the
 * socket and begin auto-reconnect. Register message/error handlers via
 * `add_message_handler` / `add_error_handler` — both return unsubscribe
 * functions. `FrontendWebsocketTransport` consumes this as its connection.
 *
 * Session-revocation close codes (`WS_CLOSE_SESSION_REVOKED`) put the client
 * in a permanently-closed state; reconnecting would just loop on 401.
 *
 * A connection-limit close (`WS_CLOSE_CONNECTION_LIMIT`) leaves the client
 * closed with `superseded` set and no reconnect scheduled — the server closed
 * this socket to admit a newer one on the same account, and reconnecting
 * would close that one in turn. An explicit `connect()` reopens.
 *
 * A permission-revoked close (`WS_CLOSE_PERMISSION_REVOKED`) leaves the client
 * closed with no reconnect scheduled, and neither `revoked` nor `superseded`
 * set: the credential is still good, but the account lost the role the
 * endpoint requires, so a reconnect would be refused at its role gate. Pending
 * and queued requests reject `forbidden`. `last_close_code` says why; an
 * explicit `connect()` reopens, for when the role has been granted again.
 */
export class FrontendWebsocketClient implements WebsocketConnection, Disposable {
	readonly #url: string;
	#auto_reconnect: boolean;
	#reconnect_delay: number;
	#reconnect_delay_max: number;
	#backoff_factor: number;

	#heartbeat_enabled: boolean;
	#heartbeat_interval: number;
	#heartbeat_receive_timeout: number;

	#queue_enabled: boolean;
	#queue_max_size: number;

	readonly #log: Logger | null;

	#next_request_id: number = 0;
	#pending: Map<JsonrpcRequestId, PendingRequest> = new Map();
	#queue: Array<QueuedRequest> = [];

	#heartbeat_timer: ReturnType<typeof setInterval> | null = null;
	/** Whether a heartbeat request is awaiting its response — at most one is outstanding. */
	#heartbeat_in_flight = false;
	/** Epoch ms of the last outgoing send, reset on open — the heartbeat activity baseline. */
	#heartbeat_send_mark: number | null = null;
	/** Epoch ms of the last incoming message, reset on open — the heartbeat activity baseline. */
	#heartbeat_receive_mark: number | null = null;

	ws: WebSocket | null = $state.raw(null);
	status: SocketStatus = $state.raw('initial');

	reconnect_count: number = $state.raw(0);
	current_reconnect_delay: number = $state.raw(0);
	/** Epoch ms of the most recent successful open. Never cleared on close. */
	last_connect_time: number | null = $state.raw(null);
	/** Epoch ms of the most recent close event or client-initiated close. */
	last_close_time: number | null = $state.raw(null);
	/** Close code from the most recent close. Initial `null` means "never closed." */
	last_close_code: number | null = $state.raw(null);
	/** Reason string from the most recent close event (may be empty). */
	last_close_reason: string | null = $state.raw(null);
	/**
	 * Epoch ms of the most recent frame written to the socket — requests,
	 * notifications, heartbeats, and cancels alike. `null` until the first send.
	 */
	last_send_time: number | null = $state.raw(null);
	/**
	 * Epoch ms of the most recent frame received — responses (including ones
	 * `request` consumes), notifications, and requests alike. `null` until the
	 * first receive.
	 */
	last_receive_time: number | null = $state.raw(null);
	/**
	 * The error thrown by the most recent attempted `send()`, or `null` if the
	 * most recent attempt succeeded or none has been attempted yet. Populated
	 * when the underlying `ws.send` throws (e.g., buffer full, serialization
	 * error); reset to `null` on the next successful send. Not touched when
	 * `send()` short-circuits because the socket is not connected — consult
	 * `connected` for that case. Wrappers surfacing per-message failure
	 * reasons can read this after a `false` return from `send()`.
	 */
	last_send_error: Error | null = $state.raw(null);

	#reconnect_timeout: ReturnType<typeof setTimeout> | null = null;
	#reconnect_scheduled_at: number | null = null;
	#revoked: boolean = $state.raw(false);
	#superseded: boolean = $state.raw(false);
	/**
	 * The sockets `connect()` tore down whose close event hasn't arrived, each
	 * with its late-close listener (`#handle_late_close`) and whether a
	 * supersede there is still heeded; `disconnect()` drops them all.
	 */
	readonly #late_watched: Map<WebSocket, LateWatch> = new Map();
	/**
	 * The sockets this client closed on its own (the heartbeat timeout): a
	 * supersede on one is no verdict sent before the client's close.
	 */
	readonly #self_closed: WeakSet<WebSocket> = new WeakSet();

	#message_handlers: Set<SocketMessageHandler> = new Set();
	#error_handlers: Set<SocketErrorHandler> = new Set();

	readonly connected: boolean = $derived(this.status === 'connected');

	/**
	 * Whether the socket is down but opening on its own — `connecting`, or
	 * `reconnecting` (waiting out a scheduled reconnect) — so a request queued
	 * now is sent without anyone calling `connect()`. `false` when connected,
	 * and when `closed` or `initial`: after a close that schedules no reconnect
	 * (`superseded`, permission revoked, `revoked`, auto-reconnect off),
	 * `disconnect()`, or `cancel_reconnect()`.
	 */
	readonly will_reconnect: boolean = $derived(
		this.status === 'connecting' || this.status === 'reconnecting'
	);

	constructor(url: string, options: FrontendWebsocketClientOptions = {}) {
		this.#url = url;
		const reconnect = options.reconnect;
		this.#auto_reconnect = reconnect !== false;
		const config = typeof reconnect === 'object' && reconnect !== null ? reconnect : {};
		this.#reconnect_delay = config.delay ?? DEFAULT_RECONNECT_DELAY;
		this.#reconnect_delay_max = config.delay_max ?? DEFAULT_RECONNECT_DELAY_MAX;
		this.#backoff_factor = config.factor ?? DEFAULT_BACKOFF_FACTOR;

		const heartbeat = options.heartbeat;
		this.#heartbeat_enabled = heartbeat !== false;
		const heartbeat_config = typeof heartbeat === 'object' && heartbeat !== null ? heartbeat : {};
		this.#heartbeat_interval = heartbeat_config.interval ?? DEFAULT_HEARTBEAT_INTERVAL;
		this.#heartbeat_receive_timeout = resolve_heartbeat_receive_timeout(
			this.#heartbeat_interval,
			heartbeat_config.receive_timeout
		);

		const queue = options.queue;
		this.#queue_enabled = queue !== false;
		const queue_config = typeof queue === 'object' ? queue : {};
		this.#queue_max_size = queue_config.max_size ?? DEFAULT_QUEUE_MAX_SIZE;

		this.#log = options.log ?? null;
	}

	/**
	 * Swap the auto-reconnect policy in place. Accepts the same shape as the
	 * constructor's `reconnect` option: `false` disables reconnect, `true` or
	 * `null`/omitted restores the defaults, or a config object customizes
	 * specific fields (missing fields fall back to defaults, not "keep
	 * current" — each call defines the whole policy atomically, same as the
	 * constructor).
	 *
	 * In-flight reconnect schedules are **monotonically shortened**: the
	 * effective total wait from arm-time never exceeds what the new policy
	 * prescribes. If the new target is already past the time already
	 * elapsed, the reconnect fires immediately (on the next tick). The wait
	 * is never extended.
	 *
	 * Turning reconnect off while a reconnect timer is pending cancels that
	 * timer and transitions status to `closed` (since the lie of
	 * `'reconnecting'` would be visible to UI indicators). Turning it back on
	 * does not synthesize a reconnect — wait for the next close.
	 *
	 * @mutates this - replaces the reconnect policy fields; may also reset
	 *   `status`, `reconnect_count`, and `current_reconnect_delay` when an
	 *   in-flight reconnect timer is cancelled or rescheduled
	 */
	set_reconnect(reconnect: boolean | FrontendWebsocketReconnectOptions | null = null): void {
		const next_auto = reconnect !== false;
		const config = typeof reconnect === 'object' && reconnect !== null ? reconnect : {};
		this.#auto_reconnect = next_auto;
		this.#reconnect_delay = config.delay ?? DEFAULT_RECONNECT_DELAY;
		this.#reconnect_delay_max = config.delay_max ?? DEFAULT_RECONNECT_DELAY_MAX;
		this.#backoff_factor = config.factor ?? DEFAULT_BACKOFF_FACTOR;

		if (this.#reconnect_timeout === null) return;

		if (!next_auto) {
			this.#cancel_reconnect();
			this.status = 'closed';
			this.#reset_reconnect_counters();
			return;
		}

		// Auto-reconnect still on: monotonically shorten the pending wait if
		// the new policy would produce a shorter total wait from arm-time.
		// Never extends.
		const scheduled_at = this.#reconnect_scheduled_at ?? Date.now();
		const elapsed = Math.max(0, Date.now() - scheduled_at);
		const remaining = Math.max(0, this.current_reconnect_delay - elapsed);
		const new_target = Math.round(
			Math.min(
				this.#reconnect_delay_max,
				this.#reconnect_delay * this.#backoff_factor ** Math.max(0, this.reconnect_count - 1)
			)
		);
		const new_remaining = Math.max(0, new_target - elapsed);
		if (new_remaining >= remaining) return;

		clearTimeout(this.#reconnect_timeout);
		this.current_reconnect_delay = new_target;
		// Keep #reconnect_scheduled_at at the original arm time so subsequent
		// set_reconnect calls compute elapsed against a stable origin.
		this.#reconnect_timeout = setTimeout(() => {
			this.#reconnect_timeout = null;
			this.#reconnect_scheduled_at = null;
			this.connect();
		}, new_remaining);
	}

	/**
	 * Swap the heartbeat policy in place. Accepts the same shape as the
	 * constructor's `heartbeat` option: `false` disables the timer, `true` or
	 * `null`/omitted restores the defaults, or a config object customizes
	 * specific fields (missing fields fall back to defaults, not "keep
	 * current" — each call defines the whole policy atomically, same as the
	 * constructor and `set_reconnect`).
	 *
	 * When connected, the live timer is restarted immediately so the new
	 * `interval` / `receive_timeout` take effect without a reconnect; when
	 * disconnected, just stashes the policy for the next open.
	 *
	 * @mutates this - replaces the heartbeat policy fields; restarts the
	 *   live heartbeat timer when connected
	 */
	set_heartbeat(heartbeat: boolean | FrontendWebsocketHeartbeatOptions | null = null): void {
		this.#heartbeat_enabled = heartbeat !== false;
		const config = typeof heartbeat === 'object' && heartbeat !== null ? heartbeat : {};
		this.#heartbeat_interval = config.interval ?? DEFAULT_HEARTBEAT_INTERVAL;
		this.#heartbeat_receive_timeout = resolve_heartbeat_receive_timeout(
			this.#heartbeat_interval,
			config.receive_timeout
		);

		if (this.connected) {
			this.#start_heartbeat();
		} else {
			this.#cancel_heartbeat();
		}
	}

	/**
	 * Cancel a scheduled reconnect without closing the client or disabling
	 * auto-reconnect. Transitions status from `reconnecting` → `closed` and
	 * resets the backoff counters — the next close still triggers a fresh
	 * reconnect cycle under the current policy. No-op when no reconnect is
	 * pending.
	 *
	 * Use this when UI state asks "stop trying for now" without the finality
	 * of `disconnect` (which also rejects pending/queued requests and
	 * clears heartbeat) or the policy change of `set_reconnect(false)`
	 * (which disables future reconnects). The queue stays intact so that
	 * calling `connect` later flushes buffered work.
	 *
	 * @mutates this - clears the pending reconnect timer, sets `status` to
	 *   `closed`, resets `reconnect_count` and `current_reconnect_delay`
	 */
	cancel_reconnect(): void {
		if (this.#reconnect_timeout === null) return;
		this.#cancel_reconnect();
		this.status = 'closed';
		this.#reset_reconnect_counters();
	}

	get url(): string {
		return this.#url;
	}

	/**
	 * Whether the server has permanently closed the session. Once `true`, all
	 * `connect()` calls are no-ops. Distinct from `status:'closed'`, which
	 * reflects any closed state (incl. user-initiated `disconnect()`).
	 */
	get revoked(): boolean {
		return this.#revoked;
	}

	/**
	 * Whether the server closed this client's socket to admit a newer
	 * connection on the same account (`WS_CLOSE_CONNECTION_LIMIT`) and it
	 * hasn't been reopened since. While `true` the client is `closed` and
	 * schedules no reconnect — reconnecting on its own would supersede a newer
	 * socket in turn, and clients past the cap would close each other in a loop.
	 *
	 * Unlike `revoked` this is not terminal: the credential is still good, and
	 * the next `connect()` clears it and reopens — only `connect()` does;
	 * `disconnect()` leaves it set. Requests in flight or queued at the close
	 * reject with `service_unavailable`; ones made afterwards buffer in the
	 * durable queue like any other call on a closed client. Reactive, so UI can
	 * say why the connection is closed and offer the reconnect.
	 *
	 * `socket_status_to_async_status` reads a superseded client as `initial`,
	 * the same as one that was never connected. An app that connects on its
	 * own when its status reads `initial` must also check `superseded`, or it
	 * rebuilds the loop.
	 */
	get superseded(): boolean {
		return this.#superseded;
	}

	/**
	 * Open the WebSocket. No-op on SSR, or if the session has been revoked.
	 * Cancels any pending reconnect and tears down any existing connection first;
	 * an open prior socket is closed with a normal-closure code. Reopens after
	 * a `superseded` close, clearing the flag.
	 *
	 * @mutates this - replaces `ws`, clears `superseded`, sets `status` to
	 *   `connecting` (or `closed` on construction failure), and on construction
	 *   failure may schedule a reconnect (mutating `reconnect_count` /
	 *   `current_reconnect_delay`)
	 */
	connect(): void {
		if (!BROWSER) return;
		if (this.#revoked) return;

		if (this.#superseded) {
			// the reconnect asked for after a supersede: a supersede still on its
			// way to a socket dropped before it is stale, though a revocation is not
			for (const watch of this.#late_watched.values()) watch.supersede = false;
		}
		this.#superseded = false;
		this.#cancel_reconnect();
		this.#teardown(DEFAULT_CLOSE_CODE, { watch_late: true });

		try {
			this.status = 'connecting';
			const ws = new WebSocket(this.#url);
			this.ws = ws;

			ws.addEventListener('open', this.#handle_open);
			ws.addEventListener('close', this.#handle_close);
			ws.addEventListener('error', this.#handle_error);
			ws.addEventListener('message', this.#handle_message);
		} catch (error) {
			this.#log?.error('[socket] failed to create WebSocket:', error);
			this.ws = null;
			if (this.#auto_reconnect) {
				this.#schedule_reconnect();
			} else {
				this.status = 'closed';
			}
		}
	}

	/**
	 * Close the WebSocket, cancel any pending reconnect, and reset the reconnect
	 * backoff counters. Puts the client in `closed` status; call `connect()` to
	 * reopen. Safe to call more than once.
	 *
	 * @param code - the close code sent to the server: 1000 or an integer in
	 *   3000–4999, the codes a browser's `WebSocket.close` accepts
	 * @throws RangeError for any other `code`, before any state changes — a browser
	 *   refuses it mid-teardown, after the listeners are dropped, which would
	 *   leave the socket open and untracked
	 * @mutates this - clears `ws`, heartbeat, and reconnect timers; sets
	 *   `status` to `closed`; rejects every pending and queued request with
	 *   `service_unavailable`
	 */
	disconnect(code: number = DEFAULT_CLOSE_CODE): void {
		if (!is_client_close_code(code)) {
			throw new RangeError(`invalid close code ${code}: must be 1000 or an integer in 3000-4999`);
		}
		this.#cancel_reconnect();
		this.#cancel_heartbeat();
		this.#teardown(code);
		// a close that reaches a socket `connect()` dropped earlier is ignored
		// now too
		for (const [ws, watch] of this.#late_watched) ws.removeEventListener('close', watch.listener);
		this.#late_watched.clear();
		this.status = 'closed';
		this.#reset_reconnect_counters();
		this.#reject_all('client disconnected', jsonrpc_errors.service_unavailable);
	}

	/** Explicit-resource-management hook — supports `using client = new FrontendWebsocketClient(url)`. */
	[Symbol.dispose](): void {
		this.disconnect();
	}

	send(data: object): boolean {
		if (!this.connected || !this.ws) return false;
		try {
			this.ws.send(JSON.stringify(data));
			this.last_send_error = null;
			const now = Date.now();
			this.#heartbeat_send_mark = now;
			this.last_send_time = now;
			return true;
		} catch (error) {
			this.#log?.error('[socket] send failed:', error);
			this.last_send_error = error instanceof Error ? error : new Error(String(error));
			return false;
		}
	}

	/**
	 * Promise-based JSON-RPC over the socket. Auto-assigns a monotonic request
	 * id (or uses an explicit one supplied via `options.id` — used by
	 * `FrontendWebsocketTransport` which delegates to this method and has its
	 * own peer-minted UUID), tracks the pending promise, and resolves when the
	 * server sends a matching response.
	 *
	 * An `undefined` `params` is omitted from the frame rather than sent as
	 * `{}` — the absent form is the parameterless call every server admits
	 * for a void input, including servers that refuse `{}`.
	 *
	 * Callers supplying an explicit `options.id` are responsible for
	 * uniqueness — the pending map is keyed by id, and a duplicate silently
	 * overwrites the prior entry. Auto-minted ids are monotonic and never
	 * collide with themselves or with peer-minted UUIDs (the types differ:
	 * integer vs string).
	 *
	 * While the socket is disconnected, the request is buffered in a bounded
	 * queue (default-on, `DEFAULT_QUEUE_MAX_SIZE`) and flushed on reopen. Pass
	 * `{queue: false}` to reject immediately when disconnected — used
	 * internally by the heartbeat, which must not fight the queue for the
	 * disconnect-detection slot.
	 *
	 * On `AbortSignal` fire: rejects the local promise *and* sends the shared
	 * `cancel` notification (`cancel_action_spec.method`) so the server-side
	 * dispatcher can abort the matching handler's `ctx.signal`. Suppressed
	 * for queued-but-never-sent (server doesn't know about it) and
	 * response-beat-cancel races.
	 *
	 * @mutates this - inserts the new pending entry into `#pending` (or
	 *   buffers into `#queue` when disconnected) and may bump
	 *   `#next_request_id`, `last_send_time`, `last_send_error`
	 * @throws ThrownJsonrpcError on the returned promise — never thrown
	 *   synchronously. Rejection codes:
	 *   - `unauthenticated` — session revoked (entry check or close code)
	 *   - `request_cancelled` — caller's `AbortSignal` fired
	 *   - `queue_overflow` — durable queue full
	 *   - `service_unavailable` — socket not connected / closed / torn down
	 *     mid-flight, including a `superseded` close
	 *   - `forbidden` — in flight or queued at a `WS_CLOSE_PERMISSION_REVOKED`
	 *     close
	 *   - `internal_error` — the frame doesn't serialize, or `ws.send` threw with
	 *     the queue off or while flushing it
	 *   - server's wire code verbatim — JSON-RPC error frame from peer
	 */
	request<R = unknown>(
		method: string,
		params?: unknown,
		options: { signal?: AbortSignal; queue?: boolean; id?: JsonrpcRequestId } = {}
	): Promise<R> {
		return new Promise<R>((resolve, reject) => {
			const resolve_typed = resolve as (result: unknown) => void;
			const reject_typed = reject as (error: ThrownJsonrpcError) => void;

			if (this.#revoked) {
				reject_typed(jsonrpc_errors.unauthenticated('[socket] session revoked'));
				return;
			}

			const { signal = null } = options;
			if (signal?.aborted) {
				reject_typed(this.#build_abort_error(method));
				return;
			}

			const id = options.id ?? ++this.#next_request_id;
			// an `undefined` `params` is omitted, never defaulted to `{}` — the
			// absent form is JSON-RPC 2.0 §4.2's parameterless call and the one
			// shape every server admits for a void input, including
			// servers that refuse `{}`
			const frame: QueuedRequest['frame'] =
				params === undefined
					? { jsonrpc: JSONRPC_VERSION, id, method }
					: { jsonrpc: JSONRPC_VERSION, id, method, params };

			// Bind the signal listener up-front so `#detach_signal` can find it by
			// reference regardless of which settlement path runs (inline send,
			// queued flush, close-time reject).
			let pending: PendingRequest | null = null;
			const signal_handler = signal
				? () => {
						if (!pending) return;
						// `Map.delete` returns true iff the entry existed — which
						// is our signal that the frame was actually written to
						// the socket (pending-only tracks in-flight). If it was
						// only queued (never sent), the server doesn't know
						// about it and doesn't need a cancel. If the response
						// beat the abort, `#handle_message` already deleted the
						// entry and detached this listener, so this closure
						// never runs in that race.
						const was_in_flight = this.#pending.delete(id);
						this.#drop_queued(id);
						this.#detach_signal(pending);
						pending = null;
						reject_typed(this.#build_abort_error(method));
						if (was_in_flight) this.#send_cancel(id);
					}
				: null;
			if (signal && signal_handler) signal.addEventListener('abort', signal_handler);

			pending = { method, resolve: resolve_typed, reject: reject_typed, signal, signal_handler };

			const should_queue = options.queue !== false && this.#queue_enabled;

			if (this.connected && this.ws) {
				const sent = this.send(frame);
				if (sent) {
					this.#pending.set(id, pending);
					return;
				}
				// Send failed mid-connected. Requeue if the queue is on, otherwise
				// reject — this socket is in an odd state but the caller asked for
				// non-durable semantics. A frame that doesn't serialize rejects
				// either way, since every flush would fail the same.
				if (should_queue && is_serializable(frame)) {
					this.#enqueue({ ...pending, id, frame });
					return;
				}
				this.#detach_signal(pending);
				reject_typed(jsonrpc_errors.internal_error(`[socket] send failed for ${method}`));
				return;
			}

			if (should_queue) {
				this.#enqueue({ ...pending, id, frame });
				return;
			}
			this.#detach_signal(pending);
			reject_typed(jsonrpc_errors.service_unavailable(`[socket] not connected (method=${method})`));
		});
	}

	add_message_handler(handler: SocketMessageHandler): () => void {
		this.#message_handlers.add(handler);
		return () => this.#message_handlers.delete(handler);
	}

	add_error_handler(handler: SocketErrorHandler): () => void {
		this.#error_handlers.add(handler);
		return () => this.#error_handlers.delete(handler);
	}

	#build_abort_error(method: string): ThrownJsonrpcError {
		return jsonrpc_errors.request_cancelled(`[socket] request aborted (method=${method})`);
	}

	/**
	 * Fire-and-forget cancel notification to the server. The dispatcher
	 * looks up the matching pending handler's per-request `AbortController`
	 * and aborts it; unknown ids no-op. Drops silently when disconnected —
	 * the server's own socket-close path will abort any in-flight handlers.
	 */
	#send_cancel(request_id: JsonrpcRequestId): void {
		this.send({
			jsonrpc: JSONRPC_VERSION,
			method: cancel_action_spec.method,
			params: { request_id }
		});
	}

	#detach_signal(pending: PendingRequest): void {
		if (pending.signal && pending.signal_handler) {
			pending.signal.removeEventListener('abort', pending.signal_handler);
		}
	}

	#enqueue(queued: QueuedRequest): void {
		if (this.#queue.length >= this.#queue_max_size) {
			this.#detach_signal(queued);
			queued.reject(
				jsonrpc_errors.queue_overflow(
					`[socket] request queue overflow (method=${queued.method}, max=${this.#queue_max_size})`
				)
			);
			return;
		}
		this.#queue.push(queued);
	}

	#drop_queued(id: JsonrpcRequestId): void {
		const index = this.#queue.findIndex((q) => q.id === id);
		if (index !== -1) this.#queue.splice(index, 1);
	}

	#flush_queue(): void {
		if (!this.connected || !this.ws) return;
		const queued = this.#queue;
		this.#queue = [];
		for (const q of queued) {
			if (q.signal?.aborted) {
				this.#detach_signal(q);
				q.reject(this.#build_abort_error(q.method));
				continue;
			}
			const sent = this.send(q.frame);
			if (sent) {
				this.#pending.set(q.id, {
					method: q.method,
					resolve: q.resolve,
					reject: q.reject,
					signal: q.signal,
					signal_handler: q.signal_handler
				});
			} else {
				this.#detach_signal(q);
				q.reject(
					jsonrpc_errors.internal_error(`[socket] queued request send failed (method=${q.method})`)
				);
			}
		}
	}

	#reject_all(reason: string, make_error: (message: string) => ThrownJsonrpcError): void {
		const pending = this.#pending;
		this.#pending = new Map();
		for (const [id, p] of pending) {
			this.#detach_signal(p);
			p.reject(make_error(`[socket] ${reason} (method=${p.method}, id=${id})`));
		}
		const queued = this.#queue;
		this.#queue = [];
		for (const q of queued) {
			this.#detach_signal(q);
			q.reject(make_error(`[socket] ${reason} (method=${q.method})`));
		}
	}

	#reject_pending_only(reason: string, make_error: (message: string) => ThrownJsonrpcError): void {
		// Socket closed but auto-reconnect will try again — pending requests were
		// in flight on the old socket so we can't correlate them after reopen;
		// queued requests haven't been sent yet and stay buffered for the flush.
		const pending = this.#pending;
		this.#pending = new Map();
		for (const [id, p] of pending) {
			this.#detach_signal(p);
			p.reject(make_error(`[socket] ${reason} (method=${p.method}, id=${id})`));
		}
	}

	#start_heartbeat(): void {
		this.#cancel_heartbeat();
		if (!this.#heartbeat_enabled) return;
		const now = Date.now();
		this.#heartbeat_send_mark = now;
		this.#heartbeat_receive_mark = now;
		// Run the check at half the interval so any event-loop blockage pauses
		// the timer itself; a dead-because-blocked socket is close enough to
		// dead-because-unresponsive that closing is arguably correct.
		const tick = Math.max(100, Math.floor(this.#heartbeat_interval / 2));
		this.#heartbeat_timer = setInterval(() => this.#heartbeat_tick(), tick);
	}

	#cancel_heartbeat(): void {
		if (this.#heartbeat_timer !== null) {
			clearInterval(this.#heartbeat_timer);
			this.#heartbeat_timer = null;
		}
	}

	#heartbeat_tick(): void {
		// a socket already closing (the server's close frame in, its close
		// event not yet) is neither the client's to close nor to ping
		if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
		const now = Date.now();
		const last_receive = this.#heartbeat_receive_mark ?? now;
		if (now - last_receive >= this.#heartbeat_receive_timeout) {
			this.#log?.info(
				`[socket] receive timeout (${now - last_receive}ms) — closing ${
					WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT
				}`
			);
			try {
				this.#self_closed.add(this.ws);
				this.ws.close(WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT, WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT_REASON);
			} catch (error) {
				this.#log?.error('[socket] heartbeat timeout close failed:', error);
			}
			return;
		}
		// Heartbeat when either direction has gone quiet: receive-only silence
		// would trip this client's receive timeout, send-only silence the
		// server's. Traffic both ways keeps both fed.
		// One outstanding heartbeat at a time — its response feeds the receive
		// side, and if it never comes the receive timeout above closes the socket.
		const last_send = this.#heartbeat_send_mark ?? now;
		if (
			!this.#heartbeat_in_flight &&
			now - Math.min(last_send, last_receive) >= this.#heartbeat_interval
		) {
			// Fire-and-forget the heartbeat. If it fails (network, serialization),
			// receive-silence detection above will close the socket on the next
			// tick. No queue — the heartbeat is the thing that tells us the
			// queue needs flushing, it must not fight the queue for the slot.
			this.#heartbeat_in_flight = true;
			void this.request(heartbeat_action_spec.method, undefined, { queue: false })
				.catch((error: unknown) => {
					this.#log?.debug('[socket] heartbeat request failed:', error);
				})
				.finally(() => {
					this.#heartbeat_in_flight = false;
				});
		}
	}

	/**
	 * Drop the current socket, closing it with `close_code` if it's still open
	 * or connecting.
	 *
	 * @param close_code - the code sent to the server
	 * @param options - `watch_late` keeps a listener for the dropped socket's
	 *   own close (`#handle_late_close`): only `connect()`'s teardown, which
	 *   opens another socket the server's verdict must still reach; a
	 *   `disconnect()` ignores whatever closes after it. `reject_pending`
	 *   (default `true`) rejects the requests in flight on the dropped socket;
	 *   the late handler passes `false`, as `#handle_close` rejects them next
	 *   with the verdict's own error.
	 */
	#teardown(close_code: number, options: TeardownOptions = {}): void {
		const { watch_late = false, reject_pending = true } = options;
		if (!this.ws) return;
		const ws = this.ws;
		// closing before this teardown sent anything, and not by this client's
		// own close (the heartbeat timeout's): the code it will close with is
		// the server's alone
		const was_closing = ws.readyState === WebSocket.CLOSING && !this.#self_closed.has(ws);
		ws.removeEventListener('open', this.#handle_open);
		ws.removeEventListener('close', this.#handle_close);
		ws.removeEventListener('error', this.#handle_error);
		ws.removeEventListener('message', this.#handle_message);

		this.#cancel_heartbeat();

		if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
			try {
				ws.close(close_code);
			} catch (error) {
				this.#log?.error('[socket] close failed:', error);
			}
			// Listeners are gone, so `#handle_close` won't fire for this close —
			// record it here so the client-initiated close is still observable.
			// A socket already closing (the heartbeat timeout's close, or the
			// server's) was closed with a code this teardown didn't send, so
			// nothing is recorded for it.
			this.#record_close(close_code, '');
		}
		// The dropped socket's close event still carries the code that ended it,
		// which may be the server's revocation or supersede, sent before this
		// teardown (a socket already closing) or crossing its close: one
		// listener stays for it (`#handle_late_close`), when a socket is being
		// opened in its place.
		if (watch_late && ws.readyState !== WebSocket.CLOSED) {
			const watch: LateWatch = {
				listener: (event) => {
					this.#late_watched.delete(ws);
					this.#handle_late_close(event, watch.supersede);
				},
				supersede: was_closing
			};
			this.#late_watched.set(ws, watch);
			ws.addEventListener('close', watch.listener, { once: true });
		}
		// The dropped socket's requests in flight can never resolve now: its
		// close reaches `#handle_close` only through `#handle_late_close`, as a
		// verdict for the socket opened since, never as its own.
		if (reject_pending) {
			this.#reject_pending_only(
				`socket torn down (code ${close_code})`,
				jsonrpc_errors.service_unavailable
			);
		}
		this.ws = null;
	}

	#record_close(code: number, reason: string): void {
		this.last_close_time = Date.now();
		this.last_close_code = code;
		this.last_close_reason = reason;
	}

	#schedule_reconnect(): void {
		if (!this.#auto_reconnect || this.#revoked) return;

		this.#cancel_reconnect();

		this.reconnect_count++;
		this.current_reconnect_delay = Math.round(
			Math.min(
				this.#reconnect_delay_max,
				this.#reconnect_delay * this.#backoff_factor ** (this.reconnect_count - 1)
			)
		);
		this.status = 'reconnecting';

		this.#reconnect_scheduled_at = Date.now();
		this.#reconnect_timeout = setTimeout(() => {
			this.#reconnect_timeout = null;
			this.#reconnect_scheduled_at = null;
			this.connect();
		}, this.current_reconnect_delay);
	}

	#cancel_reconnect(): void {
		if (this.#reconnect_timeout !== null) {
			clearTimeout(this.#reconnect_timeout);
			this.#reconnect_timeout = null;
		}
		this.#reconnect_scheduled_at = null;
	}

	/** Reset the reactive reconnect counters — the pair always travels together. */
	#reset_reconnect_counters(): void {
		this.reconnect_count = 0;
		this.current_reconnect_delay = 0;
	}

	#handle_open = (_event: Event): void => {
		this.status = 'connected';
		this.#reset_reconnect_counters();
		this.last_connect_time = Date.now();
		this.#cancel_reconnect();
		this.#start_heartbeat();
		// Flush buffered requests before anyone else can observe the open state.
		this.#flush_queue();
	};

	#handle_close = (event: CloseEvent): void => {
		// Drop the dead-socket reference so consumers reading `client.ws` never
		// see a CLOSED WebSocket during the reconnect window.
		this.ws = null;
		this.#record_close(event.code, event.reason);
		this.#cancel_heartbeat();
		// Session revocation is terminal — reconnecting would 401 in a loop.
		if (event.code === WS_CLOSE_SESSION_REVOKED) {
			this.#revoked = true;
			// terminal, so not also superseded: a supersede that came first is moot
			this.#superseded = false;
			this.status = 'closed';
			this.#cancel_reconnect();
			this.#reset_reconnect_counters();
			this.#reject_all('session revoked', jsonrpc_errors.unauthenticated);
			return;
		}
		// The server closed this socket to admit a newer one on the same account.
		// Reconnecting would supersede that one in turn — two clients past the cap
		// would close each other in a loop — so stay closed until `connect()` is
		// called. Not a revocation: the credential is still good. Nothing will
		// reopen the socket on its own, so the queue is rejected with the pending
		// requests, as when auto-reconnect is off.
		if (event.code === WS_CLOSE_CONNECTION_LIMIT) {
			this.#superseded = true;
			this.status = 'closed';
			this.#cancel_reconnect();
			this.#reset_reconnect_counters();
			this.#reject_all('connection superseded', jsonrpc_errors.service_unavailable);
			return;
		}
		// The account lost a role the endpoint requires. Reconnecting would be
		// refused at the role gate, so stay closed until `connect()` is called.
		// Not a revocation: the credential is still good, and nothing will
		// reopen the socket on its own, so the queue is rejected with the pending
		// requests.
		if (event.code === WS_CLOSE_PERMISSION_REVOKED) {
			this.status = 'closed';
			this.#cancel_reconnect();
			this.#reset_reconnect_counters();
			this.#reject_all('permission revoked', jsonrpc_errors.forbidden);
			return;
		}
		// Pending in-flight requests can't be correlated post-reconnect; reject
		// them. Queue stays so the flush on reopen replays unsent work.
		this.#reject_pending_only(
			`connection closed (code ${event.code})`,
			jsonrpc_errors.service_unavailable
		);
		// Let `#schedule_reconnect` set `status: 'reconnecting'` directly to avoid
		// a transient `'closed'` flicker; only set `'closed'` when reconnect is off.
		if (this.#auto_reconnect) {
			this.#schedule_reconnect();
		} else {
			this.status = 'closed';
			this.#reject_all(
				'connection closed, auto-reconnect disabled',
				jsonrpc_errors.service_unavailable
			);
		}
	};

	/**
	 * The close event of a socket `connect()` tore down before it closed:
	 * when it carries the server's verdict — a revocation
	 * (`WS_CLOSE_SESSION_REVOKED`), or a supersede (`WS_CLOSE_CONNECTION_LIMIT`)
	 * on a socket that was already closing at the teardown — the client takes
	 * it as if the socket it has now had heard it: that socket is torn down,
	 * and the client stays closed, revoked or superseded, instead of
	 * reconnecting into a 401 or a connection-limit loop. Every other code is
	 * the dropped socket's own business.
	 *
	 * A supersede crossing the teardown's own close is ignored: at the
	 * connection cap the server may register the socket `connect()` opened
	 * before it reads the old one's close, and evict the old one for it — the
	 * client's own reconnect, no verdict. A revocation is heeded either way. A
	 * supersede the server sent before the teardown can still land after the
	 * socket opened since was admitted, which may already have displaced the
	 * connection that won (the server admits the newest); both then sit closed
	 * until a `connect()`, which is no loop.
	 *
	 * A heartbeat-timeout close is the client's own, so a supersede on that
	 * socket is treated as crossing it; and once a `connect()` clears a
	 * supersede, a supersede still on its way to a socket dropped before is
	 * stale, so only a revocation there is heeded.
	 *
	 * Its teardown of the socket opened since leaves that socket's requests in
	 * flight to `#handle_close`, which rejects them with the verdict's error.
	 *
	 * @param event - the dropped socket's close
	 * @param supersede - whether a supersede on it is heeded: it was closing
	 *   (not by this client) before the teardown, and no `connect()` has
	 *   cleared a supersede since
	 */
	#handle_late_close(event: CloseEvent, supersede: boolean): void {
		const revoked = event.code === WS_CLOSE_SESSION_REVOKED;
		const superseded = supersede && event.code === WS_CLOSE_CONNECTION_LIMIT;
		if (!revoked && !superseded) return;
		if (this.#revoked || (superseded && this.#superseded)) return;
		// both verdicts' branches of `#handle_close` cancel any reconnect
		this.#teardown(DEFAULT_CLOSE_CODE, { reject_pending: false });
		this.#handle_close(event);
	}

	#handle_error = (event: Event): void => {
		this.#log?.error('[socket] websocket error:', event);
		for (const handler of this.#error_handlers) {
			try {
				handler(event);
			} catch (error) {
				this.#log?.error('[socket] error handler threw:', error);
			}
		}
		// Browsers fire `close` after error; reconnect logic lives there.
	};

	#handle_message = (event: MessageEvent): void => {
		const now = Date.now();
		this.#heartbeat_receive_mark = now;
		this.last_receive_time = now;

		// Intercept JSON-RPC responses for pending `request()` calls. Parse
		// defensively — if the frame isn't valid JSON or isn't a response, fall
		// through to the registered message handlers (which still see every
		// notification, plus any stray response we don't own).
		let json: unknown;
		try {
			json = JSON.parse(String(event.data));
		} catch {
			json = undefined;
		}
		if (
			typeof json === 'object' &&
			json !== null &&
			'id' in json &&
			('result' in json || 'error' in json)
		) {
			const id = (json as { id: JsonrpcRequestId | null }).id;
			if (id !== null) {
				const pending = this.#pending.get(id);
				if (pending) {
					this.#pending.delete(id);
					this.#detach_signal(pending);
					if ('error' in json && (json as { error: unknown }).error) {
						const err = (json as { error: { code?: number; message?: string; data?: unknown } })
							.error;
						// Preserve the server's wire code verbatim so the transport's
						// catch block re-emits the same code in its envelope. Fall
						// back to `internal_error` only when the frame is malformed —
						// a code missing or outside the JSON-RPC set, which no
						// `ThrownJsonrpcError` may carry.
						const wire_code: JsonrpcErrorCode = is_jsonrpc_error_code(err.code)
							? err.code
							: JSONRPC_ERROR_CODES.internal_error;
						const wire_message =
							typeof err.message === 'string' && err.message.length > 0
								? err.message
								: 'unknown error';
						pending.reject(new ThrownJsonrpcError(wire_code, wire_message, err.data));
					} else {
						pending.resolve((json as { result: unknown }).result);
					}
					return;
				}
			}
		}

		for (const handler of this.#message_handlers) {
			try {
				handler(event);
			} catch (error) {
				this.#log?.error('[socket] message handler threw:', error);
			}
		}
	};
}

/**
 * Project `SocketStatus` onto fuz_util's `AsyncStatus` — the
 * 5-way → 4-way mapping every consumer re-derives to surface connection state
 * to UI (loading indicators, retry banners). Collapses `reconnecting` into
 * `failure` (UI shows "lost, retrying") and splits `closed` by `revoked` so
 * a terminal session-revocation read as `failure` while a clean client-
 * initiated close reads as `initial` (the "not connected, not trying" state).
 * A `superseded` close reads as `initial` too — the client is not trying and
 * an explicit `connect()` reopens it; read `FrontendWebsocketClient.superseded`
 * to tell the user why, and before connecting on an `initial` status without
 * the user asking (connecting a superseded client on its own closes a newer
 * socket in turn, which is the loop the close code exists to stop). A
 * `WS_CLOSE_PERMISSION_REVOKED` close reads as `initial` the same way, with
 * neither flag set: check `FrontendWebsocketClient.last_close_code` before
 * connecting on your own, since without the role the upgrade is refused at
 * the gate.
 *
 * @param revoked - whether the session has been permanently revoked
 *   (typically `FrontendWebsocketClient.revoked`)
 */
export const socket_status_to_async_status = (
	status: SocketStatus,
	revoked: boolean
): AsyncStatus => {
	switch (status) {
		case 'initial':
			return 'initial';
		case 'connecting':
			return 'pending';
		case 'connected':
			return 'success';
		case 'reconnecting':
			return 'failure';
		case 'closed':
			return revoked ? 'failure' : 'initial';
	}
};
