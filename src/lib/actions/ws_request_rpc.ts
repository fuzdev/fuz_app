/**
 * The WebSocket-only verbs straight over a socket: what the room and presence
 * RPC wrappers (`actions/room_rpc.ts`, `actions/presence_rpc.ts`) share. No
 * Svelte here, so a consumer off the browser — a test harness, a server-side
 * client — builds the wrappers too.
 *
 * @module
 */

import type { Result } from '@fuzdev/fuz_util/result.ts';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import type { Schema } from '@fuzdev/fuz_schema/schema.ts';

import type { JsonrpcErrorObject, JsonrpcRequestId } from '../http/jsonrpc.ts';
import {
	JSONRPC_ERROR_CODES,
	jsonrpc_error_messages,
	to_thrown_jsonrpc_error
} from '../http/jsonrpc_errors.ts';
import { safe_parse_dropping_unknown_keys } from '../http/schema_helpers.ts';

/** A WebSocket-only verb's answer: its output, or the JSON-RPC error that refused it. */
export type WsRpcResult<T> = Result<{ value: T }, { error: JsonrpcErrorObject }>;

/**
 * What the WebSocket-only verbs need of the socket — a
 * `FrontendWebsocketClient` satisfies it, as does the harness's `SocketTab`
 * (`testing/cross_backend/socket_tab.ts`). `ws` is the current connection, a
 * new one each time the socket opens; `request` rejects with the JSON-RPC
 * error that refused the request (a `ThrownJsonrpcError`).
 */
export interface WsRequestSocket {
	readonly connected: boolean;
	readonly ws: object | null;
	request: (
		method: string,
		params: unknown,
		options?: { signal?: AbortSignal; queue?: boolean; id?: JsonrpcRequestId }
	) => Promise<unknown>;
}

/**
 * One verb straight over the socket's `request`, never through the RPC
 * client's transports: those fall back to HTTP while the socket is down, and
 * these verbs are mounted only on a WebSocket endpoint. A request is never
 * queued — while the socket is down it fails at once, and the caller sends it
 * again on the next connection. The answer is parsed with the verb's output
 * schema, forward-compatibly as the RPC client reads a remote result (keys a
 * newer server added are dropped, `safe_parse_dropping_unknown_keys`); one
 * that still doesn't parse is an `internal_error`, as is a rejection that
 * carries no JSON-RPC error.
 *
 * @param socket - the socket the verb goes over
 * @param method - the verb's method
 * @param output - the verb's output schema
 * @returns the verb, taking its input and answering a `WsRpcResult`, never throwing
 */
export const create_ws_rpc_call =
	<T>(socket: WsRequestSocket, method: string, output: Schema) =>
	async (input: unknown): Promise<WsRpcResult<T>> => {
		let result: unknown;
		try {
			result = await socket.request(method, input, { queue: false });
		} catch (error) {
			return {
				ok: false,
				error:
					to_thrown_jsonrpc_error(error) ??
					jsonrpc_error_messages.internal_error(to_error_message(error))
			};
		}
		const parsed = safe_parse_dropping_unknown_keys(output, result);
		if (!parsed.ok) {
			return {
				ok: false,
				error: jsonrpc_error_messages.internal_error(`${method}: malformed answer`)
			};
		}
		return { ok: true, value: parsed.value as T };
	};

/**
 * The open connection over `socket` — its `ws` while connected, else `null` —
 * what the wrappers' `connection` getters answer.
 *
 * @param socket - the socket
 * @returns the connection's identity, or `null` while the socket is down
 */
export const to_ws_rpc_connection = (socket: WsRequestSocket): object | null =>
	socket.connected ? socket.ws : null;

/**
 * A `receive` handler as a generated `FrontendActionHandlers` map takes one:
 * it reads only the event's `data.input`, so a consumer's typed event, whose
 * `data` names more, is assignable.
 */
export interface WsNotificationHandler {
	readonly receive: (event: { readonly data: { readonly input: unknown } }) => void;
}

/**
 * A `receive` handler per method, each handing the notification's params to
 * `receive` — the maps `to_room_notification_handlers` and
 * `to_presence_notification_handlers` build.
 *
 * @param methods - the notification methods
 * @param receive - the client's `receive`
 * @returns a handler per method
 */
export const to_ws_notification_handlers = <M extends string>(
	methods: ReadonlyArray<M>,
	receive: (method: M, params: unknown) => void
): Record<M, WsNotificationHandler> => {
	const handlers = {} as Record<M, WsNotificationHandler>;
	for (const method of methods) {
		handlers[method] = { receive: (event) => receive(method, event.data.input) };
	}
	return handlers;
};

/**
 * A key of a refusal's `data`, when `data` is an object — how the clients read
 * a refusal's `reason` and `retry_after`.
 *
 * @param error - the refusal
 * @param key - the `data` key
 * @returns its value, or `undefined`
 */
export const error_data_field = (error: JsonrpcErrorObject, key: string): unknown =>
	error.data !== null && typeof error.data === 'object'
		? (error.data as Record<string, unknown>)[key]
		: undefined;

/**
 * A refusal's `data.reason`, the `ERROR_*` constant that names it.
 *
 * @param error - the refusal
 * @returns the reason, or `undefined` when it names none
 */
export const error_data_reason = (error: JsonrpcErrorObject): unknown =>
	error_data_field(error, 'reason');

/** The wait before a `rate_limited` refusal's retry when it names no `retry_after`. */
export const RATE_LIMITED_RETRY_AFTER_FALLBACK_SECONDS = 1;

/**
 * How long a `rate_limited` refusal asks the caller to wait: its
 * `data.retry_after` (seconds) when that is a positive finite number, else
 * `RATE_LIMITED_RETRY_AFTER_FALLBACK_SECONDS`.
 *
 * @param error - the refusal
 * @returns the wait in milliseconds, or `null` for a refusal other than `rate_limited`
 */
export const rate_limited_wait_ms = (error: JsonrpcErrorObject): number | null => {
	if (error.code !== JSONRPC_ERROR_CODES.rate_limited) return null;
	const retry_after = error_data_field(error, 'retry_after');
	const seconds =
		typeof retry_after === 'number' && Number.isFinite(retry_after) && retry_after > 0
			? retry_after
			: RATE_LIMITED_RETRY_AFTER_FALLBACK_SECONDS;
	return seconds * 1000;
};
