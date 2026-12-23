/**
 * Frontend WebSocket transport — thin adapter over `WebsocketRpcConnection`.
 *
 * Delegates request/response correlation, the durable queue, the heartbeat,
 * and `AbortSignal`-driven cancel to the underlying connection (the
 * canonical implementation is `FrontendWebsocketClient`). The transport's
 * own job is the `Transport` contract: route inbound server-pushed
 * messages into `peer.receive`, send the resulting response back over the
 * socket (the server→client ActionPeer receive loop), and translate the
 * connection's `Promise<R>`/`ThrownJsonrpcError` shape into
 * `JsonrpcResponseOrError` envelopes. No parallel pending-request map.
 *
 * An inbound `peer/ping` whose `id` is a string or number is answered directly
 * via the built-in `peer_ping_responder` — a protocol-liveness concern that
 * works with zero consumer wiring, the same way the server runs the
 * `heartbeat` echo.
 *
 * @module
 */

import { to_error_message } from '@fuzdev/fuz_util/error.ts';

import {
	JSONRPC_ERROR_CODES,
	to_thrown_jsonrpc_error,
	jsonrpc_error_messages
} from '../http/jsonrpc_errors.ts';
import { ERROR_PAYLOAD_TOO_LARGE } from '../http/error_schemas.ts';
import {
	is_jsonrpc_notification,
	is_jsonrpc_request,
	to_jsonrpc_message_id,
	create_jsonrpc_response,
	create_jsonrpc_error_response
} from '../http/jsonrpc_helpers.ts';
import type {
	JsonrpcMessageFromClientToServer,
	JsonrpcMessageFromServerToClient,
	JsonrpcNotification,
	JsonrpcRequest,
	JsonrpcRequestId,
	JsonrpcResponseOrError,
	JsonrpcErrorObject,
	JsonrpcErrorResponse
} from '../http/jsonrpc.ts';
import {
	DEFAULT_WS_MAX_MESSAGE_BYTES,
	utf8_length_over,
	type Transport,
	type TransportSendOptions
} from './transports.ts';
import { PEER_PING_METHOD, peer_ping_responder } from './peer_ping.ts';
import { resolve_action_log, type ActionLog } from './action_event_types.ts';

/**
 * The WebSocket URL of `path` on the page's own origin — `ws:` for an `http:`
 * page, `wss:` for `https:` — the shape a backend served behind the same origin
 * as the frontend (nginx in production, the Vite dev proxy in dev) is reached
 * at. Absolute because older browsers reject a relative WebSocket URL.
 *
 * Off the browser (SSR, prerender) there is no page origin and nothing
 * connects, so `path` comes back unchanged.
 *
 * @param path - the endpoint path, e.g. `/api/ws`
 * @returns the absolute same-origin WebSocket URL in a browser, else `path`
 */
export const to_same_origin_ws_url = (path: string): string => {
	if (typeof location === 'undefined') return path;
	const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
	return `${protocol}//${location.host}${path}`;
};

/**
 * Minimal interface for a WebSocket connection, decoupled from the concrete Socket Cell.
 */
export interface WebsocketConnection {
	send: (data: object) => boolean;
	readonly connected: boolean;
	add_message_handler: (handler: (event: MessageEvent) => void) => () => void;
	add_error_handler: (handler: (event: Event) => void) => () => void;
}

/**
 * RPC-capable WebSocket connection — a `WebsocketConnection` that also
 * handles request/response correlation with timeout, queue,
 * `AbortSignal` cancel, and explicit-id support. Required by
 * `FrontendWebsocketTransport` so it can delegate the pending-map
 * bookkeeping to one canonical implementation
 * (`FrontendWebsocketClient`) instead of running a parallel one.
 *
 * Consumer wrappers around `FrontendWebsocketClient` (e.g. zzz's
 * `Socket`) implement this by adding a one-line delegate to the
 * underlying client's `request`.
 */
export interface WebsocketRpcConnection extends WebsocketConnection {
	/**
	 * Whether the connection is down but opening on its own (connecting, or
	 * waiting out a scheduled reconnect), so a request queued now will be
	 * sent without a `connect()` call. `FrontendWebsocketTransport` queues
	 * only while this holds.
	 */
	readonly will_reconnect: boolean;
	request: (
		method: string,
		params: unknown,
		options?: { signal?: AbortSignal; queue?: boolean; id?: JsonrpcRequestId }
	) => Promise<unknown>;
}

/** Options for `FrontendWebsocketTransport`. */
export interface FrontendWebsocketTransportOptions {
	/**
	 * Largest outbound message, in UTF-8 bytes of its JSON encoding. A larger
	 * request or notification is refused with an `invalid_request` error
	 * (`data.reason` `payload_too_large`) without being sent — the server
	 * closes the socket on an oversized one (failing every request in flight
	 * on it) rather than replying with an error. Defaults to
	 * `DEFAULT_WS_MAX_MESSAGE_BYTES`, the server's default cap; a consumer
	 * that raises the server's `max_message_bytes` passes the same value
	 * here. `null` skips the measurement; any other value that isn't a safe
	 * integer 0 or more makes the constructor throw.
	 *
	 * @default DEFAULT_WS_MAX_MESSAGE_BYTES
	 */
	max_message_bytes?: number | null;
	/**
	 * Where the transport's diagnostics go: an inbound frame it fails to
	 * handle at `error`, the connection's `error` events at `debug` (one fires
	 * on every failed reconnect, and the close that follows is what the
	 * connection acts on). Unset falls back to `console_action_log`, whose
	 * `debug` is silent; `null` silences them. `create_frontend_rpc_client`
	 * passes its own `log`.
	 */
	log?: ActionLog | null;
}

/**
 * The error `FrontendWebsocketTransport` answers an oversized message with —
 * `invalid_request` (the whole message is refused) carrying
 * `data.reason: 'payload_too_large'`, the REST 413's reason.
 */
export const create_message_too_large_error = (
	size: number,
	max_message_bytes: number
): JsonrpcErrorObject => ({
	code: JSONRPC_ERROR_CODES.invalid_request,
	message: `message too large: ${size} bytes exceeds the ${max_message_bytes}-byte limit`,
	data: { reason: ERROR_PAYLOAD_TOO_LARGE }
});

/**
 * Thin adapter over `WebsocketRpcConnection` (canonical implementation:
 * `FrontendWebsocketClient`). Routes inbound server-pushed requests and
 * notifications into the supplied `receive` callback and sends the request
 * response back over the socket; an inbound `peer/ping` whose `id` is a string
 * or number is answered by the built-in responder, not by `receive`. Responses
 * to requests *we* sent are owned by the connection's own `request()` pending
 * map and are ignored here.
 * An oversized outbound message (`max_message_bytes`) fails with an error
 * envelope instead of being sent (see
 * `FrontendWebsocketTransportOptions`).
 */
export class FrontendWebsocketTransport implements Transport {
	readonly transport_name = 'frontend_websocket_rpc' as const;

	/**
	 * A request sent with `queue: true` waits in the connection's durable queue
	 * while disconnected — but only while the connection `will_reconnect` on
	 * its own. After a close that won't reopen (superseded, permission revoked,
	 * `disconnect()`, auto-reconnect off) this is `false`, so
	 * `Transports.get_transport` falls back to a ready transport (HTTP) rather
	 * than leave the request waiting on a `connect()` nobody may call.
	 */
	get queues(): boolean {
		return this.#connection.will_reconnect;
	}

	#connection: WebsocketRpcConnection;
	#receive: (data: unknown) => Promise<unknown>;
	#remove_message_handler: (() => void) | null;
	#remove_error_handler: (() => void) | null;
	#max_message_bytes: number | null;
	#log: ActionLog | null;

	constructor(
		connection: WebsocketRpcConnection,
		receive: (data: unknown) => Promise<unknown>,
		options?: FrontendWebsocketTransportOptions
	) {
		this.#connection = connection;
		this.#receive = receive;
		const max_message_bytes = options?.max_message_bytes;
		this.#max_message_bytes =
			max_message_bytes === undefined ? DEFAULT_WS_MAX_MESSAGE_BYTES : max_message_bytes;
		// a `NaN` cap compares false against every size, so it would send any message
		if (
			this.#max_message_bytes !== null &&
			(!Number.isSafeInteger(this.#max_message_bytes) || this.#max_message_bytes < 0)
		) {
			throw new Error(
				`FrontendWebsocketTransport: max_message_bytes must be null or a safe integer 0 or more, got ${
					this.#max_message_bytes
				}`
			);
		}
		this.#log = resolve_action_log(options);

		// Inbound dispatch — only server-pushed requests/notifications need
		// routing here. Responses to requests we sent are correlated by the
		// connection's own `request()` pending map.
		this.#remove_message_handler = connection.add_message_handler(async (event) => {
			try {
				const data = JSON.parse(event.data);

				if (is_jsonrpc_request(data)) {
					// Built-in protocol responder — answer a server-initiated
					// `peer/ping` liveness probe over the same socket with zero
					// consumer wiring (the production twin of the cross-process
					// test transport's echo responder). Without this the server's
					// server→client `peer/ping` round-trip would always time out
					// against a real frontend.
					//
					// `is_jsonrpc_request` checks only that `id` is a key: a ping whose id
					// isn't a string or number goes to `receive`, where
					// `ActionDispatcher.receive` answers `invalid_request`.
					if (data.method === PEER_PING_METHOD && to_jsonrpc_message_id(data) !== null) {
						this.#connection.send(
							create_jsonrpc_response(data.id, peer_ping_responder(data.params))
						);
						return;
					}
					// Any other server-initiated request: dispatch through the peer
					// and send its response back over the socket — completing the
					// server→client receive loop. (Previously the response was
					// computed and dropped, so a consumer-handled server request
					// never got a reply.)
					const response = await this.#receive(data);
					if (response !== null && typeof response === 'object') {
						this.#connection.send(response);
					}
					return;
				}

				if (is_jsonrpc_notification(data)) {
					await this.#receive(data);
				}
				// Responses are owned by `connection.request()` — ignore here.
			} catch (error) {
				this.#log?.error('[ws_transport] error parsing WebSocket message:', error);
			}
		});

		this.#remove_error_handler = connection.add_error_handler((event) => {
			this.#log?.debug('[ws_transport] WebSocket error:', event);
		});
	}

	async send(
		message: JsonrpcRequest,
		options?: TransportSendOptions
	): Promise<JsonrpcResponseOrError>;
	async send(
		message: JsonrpcNotification,
		options?: TransportSendOptions
	): Promise<JsonrpcErrorResponse | null>;
	async send(
		message: JsonrpcMessageFromClientToServer,
		options?: TransportSendOptions
	): Promise<JsonrpcMessageFromServerToClient | null> {
		// Notifications fail-fast when disconnected regardless of `queue` —
		// `connection.send()` is fire-and-forget with no queue semantic, so
		// silently dropping would masquerade as success at the rpc_client
		// layer (caller would see `{ok: true}` for a lost message).
		//
		// Requests have no such gate here: `connection.request()` throws
		// `ThrownJsonrpcError` with the right code (`service_unavailable`
		// when not connected, `queue_overflow` when the durable queue is
		// full, `request_cancelled` on abort, server's wire code for peer
		// error frames), and the catch block below preserves that code
		// verbatim in the error envelope. Queuing is routed via `queue`.
		const queue = options?.queue ?? false;
		if (this.#max_message_bytes !== null) {
			// TODO measure where the frame is serialized (the connection's `send`)
			// so a sent message isn't stringified twice — needs the size check on
			// the `WebsocketRpcConnection` contract
			const size = utf8_length_over(JSON.stringify(message), this.#max_message_bytes);
			if (size !== null) {
				return create_jsonrpc_error_response(
					to_jsonrpc_message_id(message),
					create_message_too_large_error(size, this.#max_message_bytes)
				);
			}
		}
		if (is_jsonrpc_notification(message) && !this.is_ready()) {
			return create_jsonrpc_error_response(
				to_jsonrpc_message_id(message),
				jsonrpc_error_messages.service_unavailable('WebSocket not connected')
			);
		}

		if (is_jsonrpc_request(message)) {
			try {
				const result = await this.#connection.request(message.method, message.params, {
					id: message.id,
					signal: options?.signal,
					queue
				});
				// any JSON value is a valid result — `null`, primitives, and arrays pass through
				return create_jsonrpc_response(message.id, result);
			} catch (error) {
				const thrown = to_thrown_jsonrpc_error(error);
				if (thrown) return create_jsonrpc_error_response(message.id, thrown);
				return create_jsonrpc_error_response(
					message.id,
					jsonrpc_error_messages.internal_error(to_error_message(error))
				);
			}
		}

		if (is_jsonrpc_notification(message)) {
			this.#connection.send(message);
			return null;
		}

		return create_jsonrpc_error_response(
			to_jsonrpc_message_id(message),
			jsonrpc_error_messages.invalid_request()
		);
	}

	is_ready(): boolean {
		return this.#connection.connected;
	}

	/**
	 * Detach the inbound message and error handlers registered on the
	 * connection. Idempotent — subsequent calls no-op. Does not close the
	 * underlying connection (that lifecycle is owned by the caller).
	 *
	 * @mutates this - clears the two stored unsubscribe references after invoking them
	 */
	dispose(): void {
		if (this.#remove_message_handler) {
			this.#remove_message_handler();
			this.#remove_message_handler = null;
		}
		if (this.#remove_error_handler) {
			this.#remove_error_handler();
			this.#remove_error_handler = null;
		}
	}
}
