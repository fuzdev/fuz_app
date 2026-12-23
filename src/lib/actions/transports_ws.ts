/**
 * The WebSocket transport, `FrontendWebsocketTransport`, over a connection that correlates
 * responses, queues requests, and sends heartbeats itself (`WebsocketRpcConnection`, which
 * `FrontendWebsocketClient` implements).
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
 * The WebSocket URL of `path` on the page's own origin: `ws:` on an `http:` page, `wss:` on
 * `https:`. Absolute, because older browsers reject a relative WebSocket URL. Without a page (SSR,
 * prerender), `path` unchanged.
 *
 * @param path - starts with `/`, such as `/api/ws`
 */
export const to_same_origin_ws_url = (path: string): string => {
	if (typeof location === 'undefined') return path;
	const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
	return `${protocol}//${location.host}${path}`;
};

export interface WebsocketConnection {
	send: (data: object) => boolean;
	readonly connected: boolean;
	add_message_handler: (handler: (event: MessageEvent) => void) => () => void;
	add_error_handler: (handler: (event: Event) => void) => () => void;
}

/**
 * A `WebsocketConnection` that also sends requests and matches each to its response.
 * `FrontendWebsocketClient` implements it, and a wrapper around that client delegates `request` and
 * `will_reconnect` to it.
 */
export interface WebsocketRpcConnection extends WebsocketConnection {
	/**
	 * Whether the connection is down but opening on its own (connecting, or waiting out a scheduled
	 * reconnect), so a request queued now doesn't wait on a `connect()` call.
	 * `FrontendWebsocketTransport.queues` returns it.
	 */
	readonly will_reconnect: boolean;
	/**
	 * Send a request and resolve with its `result`. `FrontendWebsocketTransport` answers a rejection
	 * with the code of its `ThrownJsonrpcError`, or `internal_error` for most other errors.
	 */
	request: (
		method: string,
		params: unknown,
		options?: { signal?: AbortSignal; queue?: boolean; id?: JsonrpcRequestId }
	) => Promise<unknown>;
}

export interface FrontendWebsocketTransportOptions {
	/**
	 * Largest message `send` sends, in UTF-8 bytes of its JSON encoding. A larger request or
	 * notification is refused with an `invalid_request` error (`data.reason` `payload_too_large`)
	 * without being sent, since the server closes the socket on an oversized one, failing every request
	 * in flight on it. The answer to a request from the server is not measured.
	 *
	 * The default is the server's default cap. A consumer that raises the server's `max_message_bytes`
	 * passes the same value here. `null` skips the measurement; any other value that isn't a safe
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
 * Sends over a `WebsocketRpcConnection`, and passes the requests and notifications the server sends
 * to `receive` (normally `ActionDispatcher.receive`), sending its answer to a request back over the
 * socket. A `peer/ping` whose `id` is a string or number is answered here instead, with no handler
 * needed.
 *
 * `send` answers a request the connection rejects with an error response, keeping the code. A
 * notification while disconnected answers `service_unavailable`, whatever `queue` says.
 */
export class FrontendWebsocketTransport implements Transport {
	readonly transport_name = 'frontend_websocket_rpc' as const;

	/**
	 * Whether the connection `will_reconnect` on its own. `false` after a close that won't
	 * reopen, such as a supersede or a `disconnect()`, so `Transports.get_transport` falls back to a
	 * ready transport (HTTP) rather than leave the request waiting on a `connect()` nobody may call.
	 * `send` doesn't check it, so a direct call with `queue: true` can still wait on one.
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
					// `is_jsonrpc_request` checks only that `id` is a key: a ping whose id
					// isn't a string or number goes to `receive`, where
					// `ActionDispatcher.receive` answers `invalid_request`.
					if (data.method === PEER_PING_METHOD && to_jsonrpc_message_id(data) !== null) {
						this.#connection.send(
							create_jsonrpc_response(data.id, peer_ping_responder(data.params))
						);
						return;
					}
					const response = await this.#receive(data);
					if (response !== null && typeof response === 'object') {
						this.#connection.send(response);
					}
					return;
				}

				if (is_jsonrpc_notification(data)) {
					await this.#receive(data);
				}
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
		// Requests need no gate: `connection.request()` rejects, and the catch
		// below keeps the rejection's code.
		const queue = options?.queue ?? false;
		// TODO measure where the frame is serialized (the connection's `send`)
		// so a sent message isn't stringified twice — needs the size check on
		// the `WebsocketRpcConnection` contract
		let json: string;
		try {
			json = JSON.stringify(message);
		} catch (error) {
			return create_jsonrpc_error_response(
				to_jsonrpc_message_id(message),
				jsonrpc_error_messages.internal_error(to_error_message(error))
			);
		}
		if (this.#max_message_bytes !== null) {
			const size = utf8_length_over(json, this.#max_message_bytes);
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
