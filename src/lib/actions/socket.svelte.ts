/**
 * A reactive WebSocket client for the browser, the connection `FrontendWebsocketTransport` sends
 * over.
 *
 * `FrontendWebsocketClient` sends JSON-RPC requests as promises, queues them while disconnected,
 * reconnects with exponential backoff, and keeps an idle socket alive with a heartbeat. The queue,
 * the reconnect, and the heartbeat are on by default (`FrontendWebsocketClientOptions`).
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
/**
 * Idle interval before sending a heartbeat (ms). Keep 1.5 × this under the server's
 * `DEFAULT_WS_RECEIVE_TIMEOUT` (`actions/register_action_ws.ts`), or the server can close an idle
 * client.
 */
export const DEFAULT_HEARTBEAT_INTERVAL = 30_000;
/**
 * Max receive silence before closing with `WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT`
 * (ms), for intervals up to half of it — see `resolve_heartbeat_receive_timeout`.
 */
export const DEFAULT_HEARTBEAT_RECEIVE_TIMEOUT = 60_000;
/**
 * Minimum ratio of the heartbeat receive timeout to the heartbeat interval.
 *
 * A heartbeat goes out once a direction has been idle for `interval`, and for an interval of
 * 200 ms or more the check runs every `interval / 2`. So on an idle socket it can leave up to
 * 1.5 × `interval` after the last receive, and its response needs a round trip on top. A receive
 * timeout under 2 × `interval` can close a healthy idle socket before its heartbeat is answered,
 * so it's clamped up to this.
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
 * The receive timeout in ms that the client enforces for a heartbeat `interval` in ms:
 * `receive_timeout`, raised to at least `HEARTBEAT_RECEIVE_TIMEOUT_MIN_FACTOR` × `interval`.
 */
export const resolve_heartbeat_receive_timeout = (
	interval: number,
	receive_timeout: number = DEFAULT_HEARTBEAT_RECEIVE_TIMEOUT
): number => Math.max(receive_timeout, interval * HEARTBEAT_RECEIVE_TIMEOUT_MIN_FACTOR);
/**
 * Default bound on buffered requests while disconnected. Overflow rejects.
 *
 * Stays under `MAX_PRE_ADMISSION_FRAMES` (`actions/ws_socket_session.ts`): the queue is flushed as
 * the socket opens, and the server closes a socket that sends more frames than that before it's
 * admitted. Stays under `MAX_INBOUND_DISPATCHES_PER_CONNECTION` too, past which flushed requests
 * can be answered `queue_overflow`.
 */
export const DEFAULT_QUEUE_MAX_SIZE = 100;

/**
 * Client-side WebSocket status.
 *
 * - `initial` — before the first `connect()`, which does nothing off the browser.
 * - `connecting` — WebSocket `readyState === CONNECTING`.
 * - `connected` — opened, and its close event hasn't arrived, so a socket that is closing still
 *   reads `connected`.
 * - `reconnecting` — waiting out the backoff before the next attempt, after a close or a
 *   `WebSocket` that couldn't be constructed.
 * - `closed` — not open, and nothing is scheduled to reopen it. `connect()` does.
 */
export type SocketStatus = 'initial' | 'connecting' | 'connected' | 'reconnecting' | 'closed';

export type SocketMessageHandler = (event: MessageEvent) => void;
export type SocketErrorHandler = (event: Event) => void;

export interface FrontendWebsocketReconnectOptions {
	/**
	 * Base reconnect delay in ms.
	 *
	 * @default DEFAULT_RECONNECT_DELAY
	 */
	delay?: number;
	/**
	 * Max reconnect delay in ms (cap on exponential backoff).
	 *
	 * @default DEFAULT_RECONNECT_DELAY_MAX
	 */
	delay_max?: number;
	/**
	 * Exponential backoff factor.
	 *
	 * @default DEFAULT_BACKOFF_FACTOR
	 */
	factor?: number;
}

export interface FrontendWebsocketHeartbeatOptions {
	/**
	 * Idle duration (ms) after which a heartbeat is sent, when either nothing has been sent or nothing
	 * has been received for this long. Traffic in both directions defers it.
	 *
	 * Keep 1.5 × this under the server's `receive_timeout` (`DEFAULT_WS_RECEIVE_TIMEOUT` unless the
	 * endpoint sets one), or the server can close an idle socket before its heartbeat goes out.
	 *
	 * @default DEFAULT_HEARTBEAT_INTERVAL
	 */
	interval?: number;
	/**
	 * Receive silence (ms) after which the client closes the socket with
	 * `WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT` and reconnects. Raised to at least
	 * `HEARTBEAT_RECEIVE_TIMEOUT_MIN_FACTOR` × `interval`.
	 *
	 * @default DEFAULT_HEARTBEAT_RECEIVE_TIMEOUT
	 */
	receive_timeout?: number;
}

export interface FrontendWebsocketQueueOptions {
	/**
	 * Maximum number of requests held while the socket is disconnected.
	 * Enqueue past this rejects the new call with a `queue_overflow` error.
	 *
	 * @default DEFAULT_QUEUE_MAX_SIZE
	 */
	max_size?: number;
}

export interface FrontendWebsocketClientOptions {
	/**
	 * Automatic reconnects. `true`, `null`, or omit for the default timing; pass an object to
	 * customize it. `false` leaves the client `closed` after any close, until `connect()`.
	 */
	reconnect?: boolean | FrontendWebsocketReconnectOptions | null;
	/**
	 * Activity-aware heartbeat. `true`, `null`, or omit for defaults; pass an object to tune it.
	 * `false` sends none and never closes a silent socket. The server then closes an idle one after
	 * its own `receive_timeout`, unless that is off too.
	 */
	heartbeat?: boolean | FrontendWebsocketHeartbeatOptions | null;
	/**
	 * Durable queue for `FrontendWebsocketClient.request`. `true` or omit for defaults; `false`
	 * disables buffering (requests while disconnected reject immediately). `send` never queues.
	 */
	queue?: boolean | FrontendWebsocketQueueOptions;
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
 * A reactive WebSocket client for one URL. Nothing opens until `connect()`.
 *
 * A close the caller didn't ask for reconnects with exponential backoff. It rejects the requests
 * in flight with `service_unavailable` and keeps the queued ones for the next socket. With
 * auto-reconnect off, it leaves the client `closed` and rejects both.
 *
 * Three closes never reconnect. They reject the requests in flight and the queued ones, and leave
 * the client `closed` until a `connect()`:
 *
 * - `WS_CLOSE_SESSION_REVOKED` sets `revoked`. The requests reject as `unauthenticated`, as every
 *   request does while it is set, so a `connect()` sends nothing asked for before it.
 * - `WS_CLOSE_CONNECTION_LIMIT` sets `superseded`. The requests reject as `service_unavailable`.
 * - `WS_CLOSE_PERMISSION_REVOKED` sets neither flag, so `last_close_code` is what tells it. The
 *   requests reject as `forbidden`, and the server refuses a `connect()` while the account holds
 *   none of the endpoint's roles.
 *
 * `bind_session_socket` (`ui/session_socket.svelte.ts`) opens and closes a client with the tab's
 * session, reopens it after a revocation that left the session live, and rechecks the session after a
 * close for a lost role.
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
	/** `performance.now()` at the last outgoing send, reset on open. */
	#heartbeat_send_mark: number | null = null;
	/** `performance.now()` at the last incoming message, reset on open. */
	#heartbeat_receive_mark: number | null = null;

	ws: WebSocket | null = $state.raw(null);
	status: SocketStatus = $state.raw('initial');

	/**
	 * Reconnects scheduled in a row without a socket opening, the current one included. A
	 * `disconnect()` also resets it to 0.
	 */
	reconnect_count: number = $state.raw(0);
	/** The backoff in ms of the last reconnect scheduled, 0 whenever `reconnect_count` is. */
	current_reconnect_delay: number = $state.raw(0);
	/** Epoch ms of the most recent successful open. Never cleared on close. */
	last_connect_time: number | null = $state.raw(null);
	/**
	 * Epoch ms of the last close: a close event, or a `connect()` or `disconnect()` that closed an open
	 * or connecting socket. `null` until one. A `connect()` or `disconnect()` while the socket
	 * is already closing records nothing.
	 */
	last_close_time: number | null = $state.raw(null);
	/** The code of the close at `last_close_time`, `null` until one. */
	last_close_code: number | null = $state.raw(null);
	/**
	 * The reason of the close at `last_close_time`, `null` until one. It is `''` when none was given,
	 * as when `connect()` or `disconnect()` closed the socket.
	 */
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
	 * What the last `send()` attempt threw, such as for data that doesn't serialize, or `null` when it
	 * succeeded or there was none. A `send()` while disconnected is no attempt and leaves this as it was.
	 */
	last_send_error: Error | null = $state.raw(null);

	#reconnect_timeout: ReturnType<typeof setTimeout> | null = null;
	/** When the waiting reconnect's wait began, a `performance.now()` reading, else `null`. */
	#reconnect_scheduled_at: number | null = null;
	#revoked: boolean = $state.raw(false);
	#superseded: boolean = $state.raw(false);
	/**
	 * The sockets `connect()` tore down whose close event hasn't arrived, each
	 * with its late-close listener (`#handle_late_close`) and whether a
	 * supersede there is still heeded; `disconnect()` drops them all, as does a
	 * `connect()` that clears `revoked`.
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
	 * Whether the socket is `connecting` or `reconnecting`, so a request queued now doesn't wait on a
	 * `connect()` call.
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
	 * Replace the reconnect policy, in the shape of the constructor's `reconnect` option. A field left
	 * out of the object takes its default, not its current value.
	 *
	 * A reconnect already waiting is only ever moved earlier: it fires once the new policy's delay
	 * for this attempt has passed since the wait began, at once if it already has. A longer delay
	 * applies from the next close.
	 *
	 * `false` cancels a waiting reconnect and leaves the client `closed`, where requests already queued
	 * stay queued until a `connect()` or `disconnect()`. Turning it back on starts no reconnect: call
	 * `connect()`.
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

		const now = performance.now();
		const elapsed = now - (this.#reconnect_scheduled_at ?? now);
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
	 * Replace the heartbeat policy, in the shape of the constructor's `heartbeat` option. A field left
	 * out of the object takes its default, not its current value. On a connected client it applies at
	 * once and restarts the idle and silence counts.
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
	 * Cancel a scheduled reconnect and leave the client `closed`, with the backoff reset. No-op when no
	 * reconnect is pending.
	 *
	 * Unlike `disconnect`, it keeps queued requests for a later `connect()`. Unlike
	 * `set_reconnect(false)`, it leaves auto-reconnect on for the next close.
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
	 * Whether the server closed the socket with `WS_CLOSE_SESSION_REVOKED`, as for a revoked or expired
	 * credential. The client is then `closed` and schedules no reconnect, since the server refuses the
	 * upgrade while the credential is dead, and `request` rejects as `unauthenticated`.
	 *
	 * It doesn't say whether the session ended: revoking every API token of an account closes the
	 * sockets of its live sessions too. `connect()` clears it and reopens, for after a new login, or a
	 * recheck that found the session live. `disconnect()` leaves it set.
	 */
	get revoked(): boolean {
		return this.#revoked;
	}

	/**
	 * Whether the server closed this client's socket to admit a newer connection on the same account
	 * (`WS_CLOSE_CONNECTION_LIMIT`). The client is then `closed` and schedules no reconnect, since
	 * reconnecting on its own would close a newer socket in turn, and clients past the cap would close
	 * each other in a loop.
	 *
	 * `connect()` clears it and reopens, so a UI can say why the connection is closed and offer that.
	 * `disconnect()` leaves it set. A revocation that arrives late clears it and sets `revoked`.
	 *
	 * An app that connects on its own when `socket_status_to_async_status` reads `initial` must check
	 * this first, or it rebuilds the loop.
	 */
	get superseded(): boolean {
		return this.#superseded;
	}

	/**
	 * Open the WebSocket, replacing the current one if there is one. No-op off the browser.
	 *
	 * Replacing a socket closes it with `DEFAULT_CLOSE_CODE` and rejects its requests in flight with
	 * `service_unavailable`. Queued requests stay, and are sent when the new socket opens. A pending
	 * reconnect is cancelled, and `revoked` and `superseded` are cleared.
	 *
	 * Never throws: a `WebSocket` that can't be constructed is logged, and retried as a close is, or
	 * leaves the client `closed` with auto-reconnect off.
	 */
	connect(): void {
		if (!BROWSER) return;

		// the reconnect asked for after a revocation: another still on its way to
		// a socket dropped before is that same news, and would close the new one
		if (this.#revoked) this.#drop_late_watches();
		this.#revoked = false;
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
	 * Close the WebSocket, cancel any pending reconnect, and reject every request in flight or queued
	 * with `service_unavailable`. The client is then `closed` until `connect()`. Safe to call more than
	 * once.
	 *
	 * @param code - the close code sent to the server: 1000 or an integer in
	 *   3000–4999, the codes a browser's `WebSocket.close` accepts
	 * @throws RangeError for any other `code`, before any state changes
	 */
	disconnect(code: number = DEFAULT_CLOSE_CODE): void {
		// a browser refuses it mid-teardown, after the listeners are dropped, which
		// would leave the socket open and untracked
		if (!is_client_close_code(code)) {
			throw new RangeError(`invalid close code ${code}: must be 1000 or an integer in 3000-4999`);
		}
		this.#cancel_reconnect();
		this.#cancel_heartbeat();
		this.#teardown(code);
		// a close that reaches a socket `connect()` dropped earlier is ignored
		// now too
		this.#drop_late_watches();
		this.status = 'closed';
		this.#reset_reconnect_counters();
		this.#reject_all('client disconnected', jsonrpc_errors.service_unavailable);
	}

	/** Explicit-resource-management hook — supports `using client = new FrontendWebsocketClient(url)`. */
	[Symbol.dispose](): void {
		this.disconnect();
	}

	/**
	 * Write `data` to the socket as one JSON frame, with no response tracked. `true` means the socket
	 * took the frame, not that it arrived. `false` means it was dropped: the client isn't connected, or
	 * the write threw (`last_send_error`). Never queued.
	 */
	send(data: object): boolean {
		if (!this.connected || !this.ws) return false;
		try {
			this.ws.send(JSON.stringify(data));
			this.last_send_error = null;
			this.#heartbeat_send_mark = performance.now();
			this.last_send_time = Date.now();
			return true;
		} catch (error) {
			this.#log?.error('[socket] send failed:', error);
			this.last_send_error = error instanceof Error ? error : new Error(String(error));
			return false;
		}
	}

	/**
	 * Send a JSON-RPC request and resolve with the `result` of its response, not checked against `R`.
	 * There is no timeout: pass a `signal` to stop waiting.
	 *
	 * While disconnected the request is queued and sent when a socket opens. On a client that is
	 * `closed` or `initial` it waits until someone calls `connect()`. `{queue: false}` rejects at once
	 * instead.
	 *
	 * Aborting `signal` rejects the promise. If the request was already sent, it also sends the `cancel`
	 * notification (`cancel_action_spec`), so the server can abort the handler's `ctx.signal`.
	 *
	 * @param params - `undefined` is omitted from the frame, not sent as `{}`
	 * @param options.id - the request's id, an incrementing integer when omitted. It must be unique
	 *   among the client's unsettled requests: a duplicate replaces the earlier entry, whose promise may
	 *   never settle
	 * @throws ThrownJsonrpcError on the returned promise — never thrown
	 *   synchronously. Rejection codes:
	 *   - `unauthenticated` — session revoked, before the call or while it waits
	 *   - `request_cancelled` — caller's `AbortSignal` fired
	 *   - `queue_overflow` — durable queue full
	 *   - `service_unavailable` — not connected with the queue off, the socket closed or was replaced
	 *     with the request in flight, or `disconnect()` or a close that doesn't reconnect dropped the
	 *     queue
	 *   - `forbidden` — in flight or queued at a `WS_CLOSE_PERMISSION_REVOKED`
	 *     close
	 *   - `internal_error` — the frame doesn't serialize, or `ws.send` threw with
	 *     the queue off or while flushing it. With the queue on, a request whose `ws.send` threw waits
	 *     for the next socket to open
	 *   - the server's own code, message, and `data` — it answered with an error. A code outside
	 *     `JsonrpcErrorCode` becomes `internal_error`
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

	/**
	 * Register a handler for every inbound frame except the responses `request` consumes. What it throws
	 * is logged. Returns the function that removes it.
	 */
	add_message_handler(handler: SocketMessageHandler): () => void {
		this.#message_handlers.add(handler);
		return () => this.#message_handlers.delete(handler);
	}

	/**
	 * Register a handler for the socket's `error` events. What it throws is logged. Returns the function
	 * that removes it.
	 */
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
		// The requests in flight went out on a socket that is gone, so no response
		// can be correlated to them. Queued requests haven't been sent and are left
		// alone.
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
		const now = performance.now();
		this.#heartbeat_send_mark = now;
		this.#heartbeat_receive_mark = now;
		// `HEARTBEAT_RECEIVE_TIMEOUT_MIN_FACTOR` assumes a check at half the interval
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
		const now = performance.now();
		const last_receive = this.#heartbeat_receive_mark ?? now;
		const silence = Math.round(now - last_receive);
		if (silence >= this.#heartbeat_receive_timeout) {
			this.#log?.info(
				`[socket] receive timeout (${silence}ms) — closing ${WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT}`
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
		// One outstanding heartbeat at a time — its response feeds the receive side.
		const last_send = this.#heartbeat_send_mark ?? now;
		if (
			!this.#heartbeat_in_flight &&
			now - Math.min(last_send, last_receive) >= this.#heartbeat_interval
		) {
			// Not queued, since a heartbeat sent on a later socket says nothing about
			// this one.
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

	/** Stop listening to every socket torn down before, whatever closes it. */
	#drop_late_watches(): void {
		for (const [ws, watch] of this.#late_watched) ws.removeEventListener('close', watch.listener);
		this.#late_watched.clear();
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

		this.#reconnect_scheduled_at = performance.now();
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
		if (event.code === WS_CLOSE_SESSION_REVOKED) {
			this.#revoked = true;
			// a revocation outranks a supersede that came first
			this.#superseded = false;
			this.status = 'closed';
			this.#cancel_reconnect();
			this.#reset_reconnect_counters();
			this.#reject_all('session revoked', jsonrpc_errors.unauthenticated);
			return;
		}
		// After a connection-limit or permission close nothing reopens the socket on
		// its own, so the queue is rejected with the pending requests.
		if (event.code === WS_CLOSE_CONNECTION_LIMIT) {
			this.#superseded = true;
			this.status = 'closed';
			this.#cancel_reconnect();
			this.#reset_reconnect_counters();
			this.#reject_all('connection superseded', jsonrpc_errors.service_unavailable);
			return;
		}
		if (event.code === WS_CLOSE_PERMISSION_REVOKED) {
			this.status = 'closed';
			this.#cancel_reconnect();
			this.#reset_reconnect_counters();
			this.#reject_all('permission revoked', jsonrpc_errors.forbidden);
			return;
		}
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
	 * and the client is closed, revoked or superseded, instead of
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
	 * stale, so only a revocation there is heeded. A `connect()` that clears a
	 * revocation stops listening to those sockets, so neither is.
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
		this.#heartbeat_receive_mark = performance.now();
		this.last_receive_time = Date.now();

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
 * `SocketStatus` as fuz_util's `AsyncStatus`, for a loading indicator or a retry banner:
 * `connecting` is `pending`, `connected` is `success`, `reconnecting` is `failure`, and `closed` is
 * `failure` when `revoked`, else `initial`.
 *
 * So a client the server closed for the connection limit or a lost role reads `initial`, like one
 * that never connected. Before connecting on `initial` without the user asking, check
 * `FrontendWebsocketClient.superseded`, since that reconnect closes a newer socket in turn, and
 * `FrontendWebsocketClient.last_close_code` for `WS_CLOSE_PERMISSION_REVOKED`, since the server
 * refuses the upgrade while the account holds none of the endpoint's roles.
 *
 * @param revoked - `FrontendWebsocketClient.revoked`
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
