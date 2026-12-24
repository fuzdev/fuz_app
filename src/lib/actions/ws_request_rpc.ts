/**
 * The WebSocket-only verbs straight over a socket: what the room and presence
 * RPC wrappers (`actions/room_rpc.ts`, `actions/presence_rpc.ts`) and clients share. No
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
import { PERIODIC_INTERVAL_MS_MAX } from '../periodic.ts';

/** A WebSocket-only verb's answer: its output, or the JSON-RPC error that refused it. */
export type WsRpcResult<T> = Result<{ value: T }, { error: JsonrpcErrorObject }>;

/**
 * What the WebSocket-only verbs need of the socket — a
 * `FrontendWebsocketClient` satisfies it, as does the harness's `SocketTab`
 * (`testing/cross_backend/socket_tab.ts`).
 */
export interface WsRequestSocket {
	readonly connected: boolean;
	/** The current connection, a new object each time the socket opens. Read it only while `connected`. */
	readonly ws: object | null;
	/** Rejects with the JSON-RPC error that refused the request (a `ThrownJsonrpcError`). */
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
 * queued: while the socket is down it answers an error at once, such as
 * `service_unavailable`, and the caller sends it again on the next connection.
 * The answer is parsed with the verb's output schema, forward-compatibly as the
 * RPC client reads a remote result (keys a newer server added are dropped,
 * `safe_parse_dropping_unknown_keys`); one that still doesn't parse is an
 * `internal_error`, as is a rejection that carries no JSON-RPC error.
 *
 * @returns the verb, which never throws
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

/** The identity of the open connection over `socket`: its `ws`, or `null` while it is down. */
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
 * `receive`.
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

/** The value of `key` in a refusal's `data`, or `undefined` when `data` is no object or lacks it. */
export const error_data_field = (error: JsonrpcErrorObject, key: string): unknown =>
	error.data !== null && typeof error.data === 'object'
		? (error.data as Record<string, unknown>)[key]
		: undefined;

/**
 * A refusal's `data.reason`, to compare with an `ERROR_*` constant, or
 * `undefined` when it names none. The value is the server's, unchecked.
 */
export const error_data_reason = (error: JsonrpcErrorObject): unknown =>
	error_data_field(error, 'reason');

/** The wait before a `rate_limited` refusal's retry when it names no usable `retry_after`. */
export const RATE_LIMITED_RETRY_AFTER_FALLBACK_SECONDS = 1;

/**
 * How long a `rate_limited` refusal asks the caller to wait: its
 * `data.retry_after` (seconds) when that is a positive finite number, else
 * `RATE_LIMITED_RETRY_AFTER_FALLBACK_SECONDS`.
 *
 * @returns the wait in milliseconds, capped at `PERIODIC_INTERVAL_MS_MAX`, or `null` for a refusal
 *   other than `rate_limited`
 */
export const rate_limited_wait_ms = (error: JsonrpcErrorObject): number | null => {
	if (error.code !== JSONRPC_ERROR_CODES.rate_limited) return null;
	const retry_after = error_data_field(error, 'retry_after');
	const seconds =
		typeof retry_after === 'number' && Number.isFinite(retry_after) && retry_after > 0
			? retry_after
			: RATE_LIMITED_RETRY_AFTER_FALLBACK_SECONDS;
	return Math.min(seconds * 1000, PERIODIC_INTERVAL_MS_MAX);
};
