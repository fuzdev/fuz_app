/**
 * Why a request failed, as data — the default `error` of `AsyncSlot` and
 * `KeyedAsyncSlot`, the shared part of `AuthError`, and `TableState`'s
 * failures — worded in the reader's language at render by
 * `format_request_error`.
 *
 * A failure keeps its machine-readable code and its HTTP status; the server's
 * prose `message` rides along for an app to log and is never shown, so a page
 * in another language never shows English from the server or the client.
 *
 * The wording: a failure whose code the call site names in its `reasons`
 * reads as that label; any other reads as the plain message of its category
 * (the JSON-RPC error code name, or the one its status answers), followed by
 * its code when the code is more specific than the category
 * (`error_with_code`, "Not found. (role_grant_not_found)"). A status no
 * category answers reads as the status and code (`response_error_code`). A
 * request that got no answer reads as `connection_error`, a client-side
 * failure (`unexpected`) as `request_internal_error`.
 *
 * @module
 */

import {
	ERROR_CONNECTION_FAILED,
	HTTP_STATUS_TO_JSONRPC_ERROR_CODE,
	JSONRPC_ERROR_CODES,
	JSONRPC_ERROR_CODE_TO_NAME,
	jsonrpc_error_code_to_http_status,
	type JsonrpcErrorName
} from '../http/jsonrpc_errors.ts';
import type { JsonrpcErrorCode } from '../http/jsonrpc.ts';
import type { FuzAppLabels } from './fuz_app_labels.ts';

/**
 * Why a request failed, as data: `format_request_error` words it in the
 * reader's language.
 */
export type RequestError =
	/** A rate limit refused it, with its `retry_after` in seconds when it carried one. */
	| { kind: 'rate_limited'; retry_after: number | null }
	/**
	 * Any other failed response: its HTTP status, its machine-readable `code`
	 * (a REST body's `error`, a JSON-RPC error's `data.reason`, else its code's
	 * name; `null` when the status alone answers), which the wording may show, and its `message`, prose in the
	 * server's language (or the client's English), kept on the error for the
	 * app to log rather than shown.
	 */
	| { kind: 'response'; status: number; code: string | null; message: string | null }
	/** The request never got an answer; `message` is the cause's, kept for the app to log. */
	| { kind: 'connection'; message: string | null }
	/**
	 * Something other than the request failed — a client bug, a success body
	 * the client couldn't read; `message` is the cause's, kept for the app to
	 * log.
	 */
	| { kind: 'unexpected'; message: string | null };

/**
 * An `Error` carrying a `RequestError`, for a request that isn't JSON-RPC to
 * throw inside a slot's `run`: `to_request_error` returns its
 * `request_error` as it is.
 *
 * @example
 * ```ts
 * await this.list.run(async () => {
 * 	const response = await ui_fetch('/api/things');
 * 	if (!response.ok) throw new ThrownRequestError(await to_request_error_from_response(response));
 * 	this.things = await response.json();
 * });
 * ```
 */
export class ThrownRequestError extends Error {
	readonly request_error: RequestError;

	constructor(request_error: RequestError) {
		super(to_thrown_message(request_error));
		this.name = 'ThrownRequestError';
		this.request_error = request_error;
	}
}

/**
 * Marks `ThrownRequestError.prototype`, realm-global through `Symbol.for`, so
 * `to_request_error` recognizes one from any copy of fuz_app, where
 * `instanceof` sees only its own class.
 */
const THROWN_REQUEST_ERROR_BRAND: unique symbol = Symbol.for('@fuzdev/fuz_app/ThrownRequestError');

Object.defineProperty(ThrownRequestError.prototype, THROWN_REQUEST_ERROR_BRAND, { value: true });

/** The `Error.message` of a `ThrownRequestError`, for a log: the cause's prose when it has one. */
const to_thrown_message = (error: RequestError): string => {
	if (error.kind === 'rate_limited') return 'rate limited';
	if (error.message !== null) return error.message;
	if (error.kind === 'connection') return 'connection failed';
	if (error.kind === 'unexpected') return 'unexpected failure';
	return error.code === null ? `HTTP ${error.status}` : `HTTP ${error.status}: ${error.code}`;
};

/**
 * The JSON-RPC error code range, -32768 to -32000, reserved by the spec for
 * the protocol and its servers: every base code and every consumer code
 * `register_jsonrpc_error_code` admits (-32099 to -32000) is in it. A numeric
 * `code` outside it is some other error's (a `DOMException`'s legacy code).
 */
const is_jsonrpc_range_code = (code: unknown): code is number =>
	typeof code === 'number' && Number.isInteger(code) && code >= -32768 && code <= -32000;

/**
 * A throw that means the request got no answer: a `TypeError`, what `fetch`
 * rejects with when the network fails, and the `AbortError` / `TimeoutError`
 * it rejects with when a signal (`AbortSignal.timeout` included) gives up on
 * the wait. A slot's own aborts never reach its `map_error`.
 */
const is_connection_throw = (e: unknown): boolean => {
	// by name, not `instanceof`: a fetch from another realm (a test DOM, an
	// iframe) throws that realm's `TypeError` and `DOMException`
	if (typeof e !== 'object' || e === null) return false;
	const { name } = e as { name?: unknown };
	return name === 'TypeError' || name === 'AbortError' || name === 'TimeoutError';
};

/** A wait the server named, in seconds, when it's a positive finite number. */
const to_retry_after = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

const to_nonempty_string = (value: unknown): string | null =>
	typeof value === 'string' && value ? value : null;

/**
 * A caught throw as a `RequestError` — the default `map_error` of `AsyncSlot`
 * and `KeyedAsyncSlot`.
 *
 * - A `ThrownRequestError` (from any copy of fuz_app) gives its `request_error`.
 * - A JSON-RPC error (a throw carrying an integer `code` in the JSON-RPC
 *   range, as `to_rpc_call_error` and `ThrownJsonrpcError` shape it) is
 *   `rate_limited` for the `rate_limited` code, with `data.retry_after`, and
 *   `connection` for the HTTP transport's own `internal_error` marking a
 *   request that got no answer (`data.reason` is `ERROR_CONNECTION_FAILED`);
 *   otherwise a `response` whose `status` is the one the code answers and
 *   whose `code` is `data.reason`, else the code's name (`null` for a
 *   consumer code, which has none). A failed response the transport read
 *   without a JSON-RPC body carries the status it saw (`data.http_status`):
 *   its code was made up from that status, so it's dropped and the status
 *   decides the wording.
 * - A `TypeError`, `AbortError`, or `TimeoutError` is the request getting no
 *   answer (`connection`) — what `fetch` rejects with.
 * - Any other throw is `unexpected`: a client bug, or a success body the
 *   client couldn't read.
 *
 * @param e - what the request threw
 */
export const to_request_error = (e: unknown): RequestError => {
	const thrown =
		typeof e === 'object' && e !== null
			? (e as { code?: unknown; data?: unknown; message?: unknown })
			: null;
	if (thrown !== null && (thrown as Record<symbol, unknown>)[THROWN_REQUEST_ERROR_BRAND] === true) {
		return (e as ThrownRequestError).request_error;
	}
	const message = to_nonempty_string(thrown?.message);
	const code = thrown?.code;
	if (!is_jsonrpc_range_code(code)) {
		return { kind: is_connection_throw(e) ? 'connection' : 'unexpected', message };
	}
	const raw_data = thrown?.data;
	const data =
		typeof raw_data === 'object' && raw_data !== null && !Array.isArray(raw_data)
			? (raw_data as Record<string, unknown>)
			: null;
	const reason = to_nonempty_string(data?.reason);
	if (reason === ERROR_CONNECTION_FAILED && code === JSONRPC_ERROR_CODES.internal_error) {
		return { kind: 'connection', message: to_nonempty_string(data?.error) ?? message };
	}
	if (code === JSONRPC_ERROR_CODES.rate_limited) {
		return { kind: 'rate_limited', retry_after: to_retry_after(data?.retry_after) };
	}
	const http_status = data?.http_status;
	if (
		typeof http_status === 'number' &&
		Number.isInteger(http_status) &&
		http_status >= 400 &&
		http_status <= 599
	) {
		return { kind: 'response', status: http_status, code: reason, message };
	}
	return {
		kind: 'response',
		status: jsonrpc_error_code_to_http_status(code as JsonrpcErrorCode),
		code: reason ?? JSONRPC_ERROR_CODE_TO_NAME[code] ?? null,
		message
	};
};

/**
 * A failed `Response` as a `RequestError`: a `429` is `rate_limited` with its
 * body's `retry_after`, any other a `response` with its body's `error` code
 * and `message` when it has them (a body that isn't JSON leaves the status).
 *
 * @param response - the non-ok response; its body is read
 */
export const to_request_error_from_response = async (response: Response): Promise<RequestError> => {
	let body: Record<string, unknown> | null = null;
	try {
		const data: unknown = await response.json();
		if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
			body = data as Record<string, unknown>;
		}
	} catch {
		// no readable body: the status is all there is
	}
	if (response.status === 429) {
		return { kind: 'rate_limited', retry_after: to_retry_after(body?.retry_after) };
	}
	return {
		kind: 'response',
		status: response.status,
		code: to_nonempty_string(body?.error),
		message: to_nonempty_string(body?.message)
	};
};

/**
 * Labels for the codes a call site words itself — a refusal's `data.reason`
 * (or a REST body's `error`), or a category's name — keyed by code. A code
 * not in here reads as its category.
 */
export type RequestErrorReasons = Readonly<Partial<Record<string, () => string>>>;

/**
 * Each JSON-RPC error code name's plain message, keyed by name so a code
 * added to `JsonrpcErrorName` without a wording is a type error. Names that
 * share an HTTP status share a wording — a failure with a `data.reason` reads
 * its category from its status, so a distinction between them would come and
 * go with the reason — which puts the `400`s together and `method_not_found`
 * with `not_found`. `queue_overflow` is the exception: the client makes it,
 * never with a reason, so it always reads as itself — a service too busy to
 * take the request — not as the rate limit its `429` answers.
 */
const REQUEST_ERROR_CATEGORY_LABELS: Readonly<
	Record<JsonrpcErrorName, (labels: FuzAppLabels) => string>
> = {
	parse_error: (labels) => labels.request_invalid_request(),
	invalid_request: (labels) => labels.request_invalid_request(),
	method_not_found: (labels) => labels.request_not_found(),
	invalid_params: (labels) => labels.request_invalid_request(),
	internal_error: (labels) => labels.request_internal_error(),
	unauthenticated: (labels) => labels.request_unauthenticated(),
	forbidden: (labels) => labels.request_forbidden(),
	not_found: (labels) => labels.request_not_found(),
	conflict: (labels) => labels.request_conflict(),
	validation_error: (labels) => labels.request_invalid_request(),
	rate_limited: (labels) => labels.rate_limited(),
	service_unavailable: (labels) => labels.request_service_unavailable(),
	timeout: (labels) => labels.request_timeout(),
	queue_overflow: (labels) => labels.request_service_unavailable(),
	request_cancelled: (labels) => labels.request_cancelled()
};

const is_category = (code: string): code is JsonrpcErrorName =>
	Object.hasOwn(REQUEST_ERROR_CATEGORY_LABELS, code);

/**
 * The category a failed response reads as: its code when that is itself a
 * JSON-RPC error code name, else the name of the code its status answers,
 * else `null` (a status outside the JSON-RPC mapping, like a proxy's `502`).
 */
const to_category = (status: number, code: string | null): JsonrpcErrorName | null => {
	if (code !== null && is_category(code)) return code;
	if (!Object.hasOwn(HTTP_STATUS_TO_JSONRPC_ERROR_CODE, status)) return null;
	return JSONRPC_ERROR_CODE_TO_NAME[HTTP_STATUS_TO_JSONRPC_ERROR_CODE[status]!] ?? null;
};

/**
 * A rate limit's wording. A short wait reads as one — the spines answer
 * `retry_after: 1` when the cap is held only by attempts still in flight —
 * rather than rounding up to a minute.
 */
const format_rate_limited = (retry_after: number | null, labels: FuzAppLabels): string => {
	if (retry_after === null) return labels.rate_limited();
	if (retry_after <= 5) return labels.rate_limited_moment();
	if (retry_after < 60) return labels.rate_limited_seconds({ count: Math.ceil(retry_after) });
	return labels.rate_limited_minutes({ count: Math.ceil(retry_after / 60) });
};

/**
 * A `RequestError` in the labels' language — see the module doc for the
 * rules. Never the error's `message`.
 *
 * @param error - what failed
 * @param labels - the wording, usually `fuz_app_labels_context`'s
 * @param reasons - labels for the codes this call site words itself, by code
 */
export const format_request_error = (
	error: RequestError,
	labels: FuzAppLabels,
	reasons?: RequestErrorReasons
): string => {
	switch (error.kind) {
		case 'rate_limited':
			return format_rate_limited(error.retry_after, labels);
		case 'connection':
			return labels.connection_error();
		case 'unexpected':
			return labels.request_internal_error();
		case 'response': {
			const { status, code } = error;
			if (code !== null && reasons && Object.hasOwn(reasons, code)) {
				const reason_label = reasons[code];
				if (reason_label) return reason_label();
			}
			const category = to_category(status, code);
			if (category === null) {
				return code === null
					? labels.response_error({ status })
					: labels.response_error_code({ status, code });
			}
			const message = REQUEST_ERROR_CATEGORY_LABELS[category](labels);
			return code === null || code === category
				? message
				: labels.error_with_code({ message, code });
		}
	}
};
