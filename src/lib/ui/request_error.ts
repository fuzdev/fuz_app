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
 * reads as that text; any other reads as the plain message of its category
 * (the JSON-RPC error code name, or the one its status answers), followed by
 * its code when the code is more specific than the category
 * (`error_with_code`, "Not found. (role_grant_not_found)"). A status no
 * category answers reads as the status and code (`response_error_code`). A
 * request that got no answer reads as `connection_error`, a client-side
 * failure (`unexpected`) as `request_internal_error`. A rate limit reads as
 * its wait (`rate_limited_moment`, `rate_limited_seconds`,
 * `rate_limited_minutes`), or as `rate_limited` when it named none.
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
import type { FuzAppTexts } from './fuz_app_texts.ts';

/**
 * Why a request failed, as data: `format_request_error` words it in the
 * reader's language. A `message` is prose for the app to log, never shown.
 */
export type RequestError =
	/** A rate limit refused it, with its `retry_after` in seconds when it carried one. */
	| { kind: 'rate_limited'; retry_after: number | null }
	/**
	 * Any other failed response. `code` is machine-readable: a REST body's
	 * `error`, or a JSON-RPC error's `data.reason` or code name. It is `null` when
	 * the failure carried none, and the wording may show it.
	 */
	| { kind: 'response'; status: number; code: string | null; message: string | null }
	/** The request never got an answer. */
	| { kind: 'connection'; message: string | null }
	/**
	 * Something other than the request failed, such as a success body the client
	 * couldn't read.
	 */
	| { kind: 'unexpected'; message: string | null };

/**
 * An `Error` carrying a `RequestError`, for a request that isn't JSON-RPC to
 * throw inside a slot's `run`: `to_request_error` returns its
 * `request_error` as it is.
 *
 * @example
 * ```ts
 * await this.load.run(async (signal) => {
 * 	const response = await ui_fetch('/api/things');
 * 	if (!response.ok) throw new ThrownRequestError(await to_request_error_from_response(response));
 * 	const data = await response.json();
 * 	if (signal.aborted) return;
 * 	this.things = data;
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
 * - A JSON-RPC error, any throw with an integer `code` from -32768 to -32000:
 *   - The `rate_limited` code gives `rate_limited`, with `data.retry_after`.
 *   - `internal_error` with `ERROR_CONNECTION_FAILED` as its `data.reason`, from
 *     the HTTP transport when a request got no answer, gives `connection`.
 *   - One with `data.http_status`, from the HTTP transport when a failed response
 *     had no JSON-RPC body, gives a `response` with that status. Its `code` is
 *     `data.reason` or `null`, since the transport made the error's own code up
 *     from the status.
 *   - Any other gives a `response` with the status its code answers. Its `code`
 *     is `data.reason`, else the error code's name, or `null` for a consumer
 *     code, which has none.
 * - A `TypeError`, `AbortError`, or `TimeoutError` is `connection`: what `fetch`
 *   rejects with when the request gets no answer. A client bug that throws a
 *   `TypeError` reads the same.
 * - Any other throw is `unexpected`, such as a success body the client couldn't
 *   read.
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
 * To fail a slot's `run` with it, throw it in a `ThrownRequestError`: thrown as it
 * is, it reads as `unexpected`.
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
 * Texts for the codes a call site words itself — a refusal's `data.reason`
 * (or a REST body's `error`), or a category's name — keyed by code. A code
 * not in here reads as its category. Only a `response` failure is looked up, not
 * a `rate_limited` one.
 */
export type RequestErrorReasons = Readonly<Partial<Record<string, () => string>>>;

/**
 * Each JSON-RPC error code name's plain message, keyed by name so a code
 * added to `JsonrpcErrorName` without a wording is a type error. Names that
 * share an HTTP status share a wording — a failure with a `data.reason` reads
 * its category from its status, so a distinction between them would come and
 * go with the reason — which puts the `400`s together and `method_not_found`
 * with `not_found`. `queue_overflow` is the exception: without a reason it reads
 * as a service too busy to take the request, and with one as the rate limit its
 * `429` answers.
 */
const REQUEST_ERROR_CATEGORY_TEXTS: Readonly<
	Record<JsonrpcErrorName, (texts: FuzAppTexts) => string>
> = {
	parse_error: (texts) => texts.request_invalid_request(),
	invalid_request: (texts) => texts.request_invalid_request(),
	method_not_found: (texts) => texts.request_not_found(),
	invalid_params: (texts) => texts.request_invalid_request(),
	internal_error: (texts) => texts.request_internal_error(),
	unauthenticated: (texts) => texts.request_unauthenticated(),
	forbidden: (texts) => texts.request_forbidden(),
	not_found: (texts) => texts.request_not_found(),
	conflict: (texts) => texts.request_conflict(),
	validation_error: (texts) => texts.request_invalid_request(),
	rate_limited: (texts) => texts.rate_limited(),
	service_unavailable: (texts) => texts.request_service_unavailable(),
	timeout: (texts) => texts.request_timeout(),
	queue_overflow: (texts) => texts.request_service_unavailable(),
	request_cancelled: (texts) => texts.request_cancelled()
};

const is_category = (code: string): code is JsonrpcErrorName =>
	Object.hasOwn(REQUEST_ERROR_CATEGORY_TEXTS, code);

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
 * A rate limit's wording. The shortest waits read as a moment: the spines answer
 * `retry_after: 1` when the cap is held only by attempts still in flight.
 */
const format_rate_limited = (retry_after: number | null, texts: FuzAppTexts): string => {
	if (retry_after === null) return texts.rate_limited();
	if (retry_after <= 5) return texts.rate_limited_moment();
	if (retry_after < 60) return texts.rate_limited_seconds({ count: Math.ceil(retry_after) });
	return texts.rate_limited_minutes({ count: Math.ceil(retry_after / 60) });
};

/**
 * A `RequestError` in the texts' language — see the module doc for the
 * rules. Never the error's `message`.
 *
 * @param error - what failed
 * @param texts - the wording, usually `fuz_app_texts_context`'s
 * @param reasons - texts for the codes this call site words itself, by code
 */
export const format_request_error = (
	error: RequestError,
	texts: FuzAppTexts,
	reasons?: RequestErrorReasons
): string => {
	switch (error.kind) {
		case 'rate_limited':
			return format_rate_limited(error.retry_after, texts);
		case 'connection':
			return texts.connection_error();
		case 'unexpected':
			return texts.request_internal_error();
		case 'response': {
			const { status, code } = error;
			if (code !== null && reasons && Object.hasOwn(reasons, code)) {
				const reason_text = reasons[code];
				if (reason_text) return reason_text();
			}
			const category = to_category(status, code);
			if (category === null) {
				return code === null
					? texts.response_error({ status })
					: texts.response_error_code({ status, code });
			}
			const message = REQUEST_ERROR_CATEGORY_TEXTS[category](texts);
			return code === null || code === category
				? message
				: texts.error_with_code({ message, code });
		}
	}
};
