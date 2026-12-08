/**
 * JSON-RPC error infrastructure for fuz_app routes.
 *
 * Provides error types, named constructors, and HTTP status mapping
 * for the throw/catch error pattern used by `apply_route_specs`.
 * Core error codes (5 standard + 10 general application). Domain-specific
 * codes stay in consumers — add by casting `as JsonrpcErrorCode`, and
 * declare each one's HTTP status with `register_jsonrpc_error_code`.
 *
 * The `JsonrpcErrorCode` and `JsonrpcErrorObject` types are inferred from
 * the schemas of `http/jsonrpc.ts` — this module re-uses those as the single
 * source of truth.
 *
 * Complementary to `http/error_schemas.ts`: that module is declarative
 * (schemas for surface introspection), this one is runtime
 * (throw + catch + map).
 *
 * @module
 */

import { DEV } from 'esm-env';
import { is_db_unavailable_error } from '../db/pg_error.ts';
import { is_service_unavailable_error } from './service_unavailable.ts';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import {
	JSONRPC_PARSE_ERROR,
	JSONRPC_INVALID_REQUEST,
	JSONRPC_METHOD_NOT_FOUND,
	JSONRPC_INVALID_PARAMS,
	JSONRPC_INTERNAL_ERROR,
	JSONRPC_SERVER_ERROR_START,
	JSONRPC_SERVER_ERROR_END,
	is_jsonrpc_error_code,
	type JsonrpcErrorCode,
	type JsonrpcErrorObject
} from './jsonrpc.ts';

/** Default message for unknown errors. */
export const UNKNOWN_ERROR_MESSAGE = 'unknown error';

/**
 * `error.data.reason` on the `internal_error` a client's transport reports when its
 * request never got an answer (`fetch` rejected: the network, DNS, a refused
 * connection) — the client's own marker, never on the wire, so a reader can
 * tell an unreachable server from a server's `500`. The cause's message is
 * `data.error`.
 */
export const ERROR_CONNECTION_FAILED = 'connection_failed' as const;

/** Names of standard and general application JSON-RPC error codes. */
export type JsonrpcErrorName =
	| 'parse_error'
	| 'invalid_request'
	| 'method_not_found'
	| 'invalid_params'
	| 'internal_error'
	| 'unauthenticated'
	| 'forbidden'
	| 'not_found'
	| 'conflict'
	| 'validation_error'
	| 'rate_limited'
	| 'service_unavailable'
	| 'timeout'
	| 'queue_overflow'
	| 'request_cancelled';

/**
 * Standard JSON-RPC error codes (5) plus general application codes (10).
 *
 * Extensible — consumers add domain-specific codes to their own objects
 * by casting `as JsonrpcErrorCode`, and declare each one's HTTP status with
 * `register_jsonrpc_error_code`. Application codes use the -32000 to
 * -32099 range reserved by the JSON-RPC spec.
 *
 * Frozen with `Object.freeze` to convert accidental mutation (test
 * cross-contamination, cast escapes) into loud TypeErrors. Spread into
 * a fresh object to extend.
 */
export const JSONRPC_ERROR_CODES = Object.freeze({
	// Standard JSON-RPC errors — values from jsonrpc.ts
	parse_error: JSONRPC_PARSE_ERROR,
	invalid_request: JSONRPC_INVALID_REQUEST,
	method_not_found: JSONRPC_METHOD_NOT_FOUND,
	invalid_params: JSONRPC_INVALID_PARAMS,
	internal_error: JSONRPC_INTERNAL_ERROR,

	// General application errors (-32000 to -32099)
	/**
	 * Same as HTTP 401 "unauthorized", but correctly named.
	 *
	 * @see https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status#client_error_responses
	 */
	unauthenticated: -32001 as JsonrpcErrorCode,
	/**
	 * Named to match HTTP 403 — avoids confusion with 401 which
	 * is incorrectly named "unauthorized" in HTTP.
	 */
	forbidden: -32002 as JsonrpcErrorCode,
	not_found: -32003 as JsonrpcErrorCode,
	conflict: -32004 as JsonrpcErrorCode,
	/**
	 * Application-level validation failures (business logic).
	 * Use `invalid_params` (-32602) for schema/parsing failures.
	 */
	validation_error: -32005 as JsonrpcErrorCode,
	rate_limited: -32006 as JsonrpcErrorCode,
	service_unavailable: -32007 as JsonrpcErrorCode,
	timeout: -32008 as JsonrpcErrorCode,
	/**
	 * Backpressure — a buffer refused a new request because it was full: on the
	 * client an outbound buffer (e.g. `FrontendWebsocketClient`'s disconnected
	 * request queue), on the server a WebSocket already running
	 * `MAX_INBOUND_DISPATCHES_PER_CONNECTION` requests. Distinct from
	 * `rate_limited`, which signals a server-side policy over time.
	 */
	queue_overflow: -32009 as JsonrpcErrorCode,
	/**
	 * Caller-initiated cancellation (e.g. `AbortSignal` fired). Cooperative,
	 * not a failure — the request did not complete because the caller asked
	 * for it to stop.
	 */
	request_cancelled: -32010 as JsonrpcErrorCode
}) as Readonly<Record<JsonrpcErrorName, JsonrpcErrorCode>>;

/**
 * Call `get` and return its value in development, return `undefined` in
 * production without calling it — so `JSON.stringify` drops the field from the
 * response, and production pays nothing to build it.
 *
 * The single gate for keeping internal diagnostic detail out of production
 * error responses. Two classes flow through it:
 *
 * - **Validation `issues`** — the issues array exposes field names, types, and
 *   constraints, enough to reverse-engineer an input schema (including on
 *   public/unauthenticated actions). Gate the whole `data` object on JSON-RPC
 *   errors (so `error.data` is absent, matching the Rust spine) and the
 *   `issues` field on flat REST error bodies.
 * - **Raw exception messages** — an unhandled handler error's `message` can
 *   carry paths, SQL, or secrets. Gate it so production returns the generic
 *   `internal_error` and development keeps the real message for DX.
 *
 * A legitimate caller only ever needs the error code and a stable message.
 *
 * A thunk rather than a value because the detail costs work to build — mapping
 * a failed parse's issues walks the input — and a caller must not be able to
 * make production pay for, or trip on, that work.
 *
 * @param get - builds the diagnostic detail, called only in development
 * @returns the detail in development, `undefined` in production
 * @nodocs
 */
export const dev_only = <T>(get: () => T): T | undefined => (DEV ? get() : undefined);

/**
 * Named constructors for `JsonrpcErrorObject` values.
 *
 * Each function creates a JSON-RPC error object with the correct
 * code and a sensible default message. Used by the catch layer in
 * `apply_route_specs` to build response bodies.
 *
 * Frozen so tests must compose new objects rather than monkey-patch.
 */
export const jsonrpc_error_messages = Object.freeze({
	parse_error: (data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.parse_error,
		message: 'parse error',
		data
	}),

	invalid_request: (data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.invalid_request,
		message: 'invalid request',
		data
	}),

	method_not_found: (method?: string, data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.method_not_found,
		message: method ? `method not found: ${method}` : 'method not found',
		data
	}),

	invalid_params: (message?: string, data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.invalid_params,
		message: message ?? 'invalid params',
		data
	}),

	internal_error: (
		message: string = 'internal server error',
		data?: unknown
	): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.internal_error,
		message,
		data
	}),

	unauthenticated: (message: string = 'unauthenticated', data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.unauthenticated,
		message,
		data
	}),

	forbidden: (message: string = 'forbidden', data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.forbidden,
		message,
		data
	}),

	not_found: (resource?: string, data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.not_found,
		message: resource ? `${resource} not found` : 'not found',
		data
	}),

	conflict: (message: string = 'conflict', data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.conflict,
		message,
		data
	}),

	validation_error: (message: string = 'validation error', data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.validation_error,
		message,
		data
	}),

	rate_limited: (message: string = 'rate limited', data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.rate_limited,
		message,
		data
	}),

	service_unavailable: (
		message: string = 'service unavailable',
		data?: unknown
	): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.service_unavailable,
		message,
		data
	}),

	timeout: (message: string = 'timeout', data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.timeout,
		message,
		data
	}),

	queue_overflow: (message: string = 'queue overflow', data?: unknown): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.queue_overflow,
		message,
		data
	}),

	request_cancelled: (
		message: string = 'request cancelled',
		data?: unknown
	): JsonrpcErrorObject => ({
		code: JSONRPC_ERROR_CODES.request_cancelled,
		message,
		data
	})
}) as Readonly<Record<JsonrpcErrorName, (...args: Array<any>) => JsonrpcErrorObject>>;

/**
 * The message a failed pool checkout or a timed-out statement answers with, on
 * both spines — the
 * Rust `fuz_http::DB_UNAVAILABLE_MESSAGE`.
 */
export const DB_UNAVAILABLE_MESSAGE = 'database unavailable';

/**
 * The message of the `service_unavailable` an RPC request gets over `/rpc`
 * when the server's in-flight budget on inbound JSON can't hold it
 * (`http/inbound_budget.ts`) — the Rust `fuz_http::INBOUND_BUDGET_EXHAUSTED_MESSAGE`.
 */
export const INBOUND_BUDGET_EXHAUSTED_MESSAGE = 'server busy';

/**
 * Realm-global brand on `ThrownJsonrpcError.prototype`. `Symbol.for` makes
 * every copy of this module that one process resolves mint the same key, so
 * `to_thrown_jsonrpc_error` recognizes a `ThrownJsonrpcError` from any copy
 * of fuz_app, where `instanceof` sees only its own class.
 */
const THROWN_JSONRPC_ERROR_BRAND: unique symbol = Symbol.for('@fuzdev/fuz_app/ThrownJsonrpcError');

/**
 * Error class carrying a JSON-RPC error code — thrown by handlers, read by
 * `to_thrown_jsonrpc_error`, and mapped to HTTP status + JSON-RPC error response.
 *
 * Named for what it is: an error with a JSON-RPC error code that gets thrown.
 */
export class ThrownJsonrpcError extends Error {
	code: JsonrpcErrorCode;
	data?: unknown;

	constructor(code: JsonrpcErrorCode, message: string, data?: unknown, options?: ErrorOptions) {
		super(message, options);
		this.code = code;
		this.data = data;
	}
}

Object.defineProperty(ThrownJsonrpcError.prototype, THROWN_JSONRPC_ERROR_BRAND, { value: true });

/**
 * The JSON-RPC error a thrown value carries: a `ThrownJsonrpcError` from any
 * copy of fuz_app, recognized by its realm-global brand rather than
 * `instanceof` (two resolved copies of fuz_app in one process have two
 * classes), whose `code` is a JSON-RPC error code. Anything else is no
 * JSON-RPC error — a foreign error class carrying a JSON-RPC-shaped `code`
 * (another library's RPC error), or a `ThrownJsonrpcError` whose `code` was
 * cast outside the JSON-RPC set — so each caller masks it.
 *
 * A failed pool checkout, a timed-out statement, a deadlock, or a capability at capacity
 * (`is_service_unavailable_error`, `http/service_unavailable.ts`) is the server
 * unavailable for now: `service_unavailable` with
 * `DB_UNAVAILABLE_MESSAGE` and no `data` (HTTP 503), the Rust spine's
 * `fuz_http::db_unavailable`.
 *
 * The one thrown → wire conversion: the REST catch layer
 * (`apply_route_specs`), the RPC dispatch core (`perform_action`),
 * `create_jsonrpc_error_response_from_thrown`, the frontend HTTP and
 * WebSocket transports, and `ActionEvent`'s handler-throw normalization all
 * read a thrown error through it, each keeping its own masking of everything
 * else.
 *
 * @param err - the thrown value
 * @returns the error object (`data` present only when the error carries one), or `null` when `err` is no JSON-RPC error
 */
export const to_thrown_jsonrpc_error = (err: unknown): JsonrpcErrorObject | null => {
	if (!(err instanceof Error)) return null;
	if (is_service_unavailable_error(err)) {
		return {
			code: JSONRPC_ERROR_CODES.service_unavailable,
			message: is_db_unavailable_error(err) ? DB_UNAVAILABLE_MESSAGE : err.message
		};
	}
	const {
		code,
		data,
		[THROWN_JSONRPC_ERROR_BRAND]: brand
	} = err as {
		code?: unknown;
		data?: unknown;
		[THROWN_JSONRPC_ERROR_BRAND]?: unknown;
	};
	if (brand !== true || !is_jsonrpc_error_code(code)) return null;
	const error: JsonrpcErrorObject = { code, message: err.message };
	if (data !== undefined) error.data = data;
	return error;
};

const create_error_thrower =
	<TFn extends (...args: Array<any>) => JsonrpcErrorObject>(
		error_fn: TFn
	): ((...args: Parameters<TFn>) => ThrownJsonrpcError) =>
	(...args: Parameters<TFn>) => {
		const m = error_fn(...args);
		return new ThrownJsonrpcError(m.code, m.message, m.data);
	};

/**
 * Named constructors for `ThrownJsonrpcError`.
 *
 * Usage: `throw jsonrpc_errors.not_found('user')` or `throw jsonrpc_errors.forbidden()`.
 */
export const jsonrpc_errors = {
	parse_error: create_error_thrower(jsonrpc_error_messages.parse_error),
	invalid_request: create_error_thrower(jsonrpc_error_messages.invalid_request),
	method_not_found: create_error_thrower(jsonrpc_error_messages.method_not_found),
	invalid_params: create_error_thrower(jsonrpc_error_messages.invalid_params),
	internal_error: create_error_thrower(jsonrpc_error_messages.internal_error),
	unauthenticated: create_error_thrower(jsonrpc_error_messages.unauthenticated),
	forbidden: create_error_thrower(jsonrpc_error_messages.forbidden),
	not_found: create_error_thrower(jsonrpc_error_messages.not_found),
	conflict: create_error_thrower(jsonrpc_error_messages.conflict),
	validation_error: create_error_thrower(jsonrpc_error_messages.validation_error),
	rate_limited: create_error_thrower(jsonrpc_error_messages.rate_limited),
	service_unavailable: create_error_thrower(jsonrpc_error_messages.service_unavailable),
	timeout: create_error_thrower(jsonrpc_error_messages.timeout),
	queue_overflow: create_error_thrower(jsonrpc_error_messages.queue_overflow),
	request_cancelled: create_error_thrower(jsonrpc_error_messages.request_cancelled)
} as const satisfies Record<JsonrpcErrorName, (...args: Array<any>) => ThrownJsonrpcError>;

// --- HTTP status mapping ---

/**
 * The HTTP status each base JSON-RPC error code answers, keyed by name so a
 * builtin added without a status is a type error. Entry order is the reverse
 * map's tie-break (last wins).
 */
const BASE_JSONRPC_ERROR_CODE_HTTP_STATUSES = {
	parse_error: 400,
	invalid_request: 400,
	method_not_found: 404,
	invalid_params: 400,
	internal_error: 500,
	unauthenticated: 401,
	forbidden: 403,
	not_found: 404,
	conflict: 409,
	validation_error: 422,
	// queue_overflow shares 429 with rate_limited — listed first so the
	// last-wins reverse map resolves 429 to rate_limited (a policy) rather
	// than a full buffer
	queue_overflow: 429,
	rate_limited: 429,
	service_unavailable: 503,
	timeout: 504,
	request_cancelled: 499 // nginx "client closed request"
} as const satisfies Record<JsonrpcErrorName, number>;

/**
 * The HTTP status each JSON-RPC error code answers — the base set, plus each
 * consumer code `register_jsonrpc_error_code` adds.
 *
 * Module-private so a consumer can't remap a base code or skip the checks
 * registration makes; read it through `jsonrpc_error_code_to_http_status`.
 */
const jsonrpc_error_code_http_statuses = new Map<number, number>(
	Object.entries(BASE_JSONRPC_ERROR_CODE_HTTP_STATUSES).map(([name, status]) => [
		JSONRPC_ERROR_CODES[name as JsonrpcErrorName],
		status
	])
);

/** Every code `JSONRPC_ERROR_CODES` defines — the numbers a consumer code may not reuse. */
const BASE_JSONRPC_ERROR_CODE_SET: ReadonlySet<number> = new Set(
	Object.values(JSONRPC_ERROR_CODES)
);

/**
 * Read the `error` member of a peer's error reply — the reply a connected
 * client sends to a server-initiated request — as the error the awaiting
 * caller gets. Twin of the Rust spine's `parse_inbound_error` (`fuz_http`).
 *
 * The peer is untrusted, so the read is lenient and always yields a base-set
 * error: a `code` that isn't one of `JSONRPC_ERROR_CODES` (a consumer's code
 * included — the wire carries no HTTP status to rebuild one with — and any
 * non-integer) is `internal_error` (an integral float spelling, `-32002.0`, is
 * its integer, as on the Rust spine); a `message` that isn't a string is
 * `'peer error'`; and an own `data` passes through as sent, `null` included.
 * An `error` that isn't an object (`null`, an array) is read as one with none
 * of the three.
 *
 * @param error - the reply's `error` member, of any shape
 * @returns the error object the caller sees
 */
export const parse_inbound_jsonrpc_error = (error: unknown): JsonrpcErrorObject => {
	const obj =
		typeof error === 'object' && error !== null && !Array.isArray(error)
			? (error as Record<string, unknown>)
			: null;
	const code = obj?.code;
	const message = obj?.message;
	const parsed: JsonrpcErrorObject = {
		code:
			typeof code === 'number' && BASE_JSONRPC_ERROR_CODE_SET.has(code)
				? (code as JsonrpcErrorCode)
				: JSONRPC_ERROR_CODES.internal_error,
		message: typeof message === 'string' ? message : 'peer error'
	};
	if (obj !== null && Object.hasOwn(obj, 'data')) parsed.data = obj.data;
	return parsed;
};

/**
 * Declare a consumer JSON-RPC error code and the HTTP status it answers, so
 * `jsonrpc_error_code_to_http_status` maps it instead of falling back to 500.
 *
 * Call once at module load, beside the code's declaration — the module's
 * import is then a side effect, so list it in the package's `sideEffects`.
 * Registering the same code again with the same status is a no-op, so a
 * module evaluated twice (a duplicated dependency, a test reload) is fine.
 * A registered code joins neither `HTTP_STATUS_TO_JSONRPC_ERROR_CODE` (a bare
 * status carries no consumer meaning, e.g. a proxy's envelope-less 502) nor
 * `JSONRPC_ERROR_CODE_TO_NAME` (its name lives in the consumer's own
 * taxonomy), matching the Rust spine's `ConsumerErrorCode`, which carries a
 * code and a status only.
 *
 * @param code - a new code in the -32099 to -32000 server-error range
 * @param http_status - the 4xx or 5xx status the code answers
 * @throws Error when `code` is not an integer in -32099 to -32000, is a code
 *   `JSONRPC_ERROR_CODES` defines, or is already registered with another
 *   status, or when `http_status` is not an integer in 400 to 599
 * @example
 * ```ts
 * export const JSONRPC_ERROR_CODES = {
 * 	...BASE_JSONRPC_ERROR_CODES,
 * 	ai_provider_error: -32020 as JsonrpcErrorCode
 * } as const;
 * register_jsonrpc_error_code(JSONRPC_ERROR_CODES.ai_provider_error, 502);
 * ```
 */
export const register_jsonrpc_error_code = (code: JsonrpcErrorCode, http_status: number): void => {
	if (
		!Number.isInteger(code) ||
		code < JSONRPC_SERVER_ERROR_END ||
		code > JSONRPC_SERVER_ERROR_START
	) {
		throw new Error(
			`a consumer JSON-RPC error code must be an integer in ${JSONRPC_SERVER_ERROR_END} to ${JSONRPC_SERVER_ERROR_START}, got ${code}`
		);
	}
	if (BASE_JSONRPC_ERROR_CODE_SET.has(code)) {
		throw new Error(`a consumer JSON-RPC error code may not reuse a base-set code, got ${code}`);
	}
	if (!Number.isInteger(http_status) || http_status < 400 || http_status > 599) {
		throw new Error(
			`a consumer JSON-RPC error code must answer a 4xx or 5xx status, got ${http_status} for ${code}`
		);
	}
	const registered = jsonrpc_error_code_http_statuses.get(code);
	if (registered === undefined) {
		jsonrpc_error_code_http_statuses.set(code, http_status);
	} else if (registered !== http_status) {
		throw new Error(
			`JSON-RPC error code ${code} is already registered with status ${registered}, not ${http_status}`
		);
	}
};

/**
 * Maps HTTP status codes to JSON-RPC error codes (reverse mapping), over the
 * base set only — built once at module load, before any consumer code is
 * registered, and frozen.
 *
 * When multiple error codes map to the same HTTP status (e.g. parse_error
 * and invalid_request both map to 400), the last one wins. Use for
 * best-effort HTTP → JSON-RPC translation.
 */
export const HTTP_STATUS_TO_JSONRPC_ERROR_CODE: Readonly<Record<number, JsonrpcErrorCode>> =
	Object.freeze(
		Object.fromEntries(
			Array.from(jsonrpc_error_code_http_statuses, ([code, status]) => [
				status,
				code as JsonrpcErrorCode
			])
		)
	);

/**
 * Map a JSON-RPC error code to an HTTP status code.
 *
 * Returns 500 for unrecognized codes (a consumer code never passed to
 * `register_jsonrpc_error_code` answers internal server error). The return
 * is narrowed to Hono's `ContentfulStatusCode` so call sites can
 * pass the result to `c.json(body, status)` without `as any` —
 * 499 (nginx "client closed request") is non-standard and gets
 * absorbed by the cast here rather than at every dispatcher branch.
 */
export const jsonrpc_error_code_to_http_status = (code: JsonrpcErrorCode): ContentfulStatusCode =>
	(jsonrpc_error_code_http_statuses.get(code) ?? 500) as ContentfulStatusCode;

/**
 * The HTTP headers a JSON-RPC error derives from itself over HTTP: a
 * `rate_limited` error carrying a `data.retry_after` (seconds) whose ceiling is
 * a whole number from 0 to `Number.MAX_SAFE_INTEGER` answers
 * `Retry-After: ceil(retry_after)`, as REST's 429 does. A WS frame has no
 * headers and carries `data.retry_after` alone. Twin of the Rust spine's
 * `jsonrpc_error_http_response` (`fuz_http`), which takes the same range.
 *
 * @param error - the error the envelope carries
 * @returns the headers to add; empty for any other error, and for a
 *   `rate_limited` without a `retry_after` in range
 */
export const jsonrpc_error_http_headers = (error: JsonrpcErrorObject): Record<string, string> => {
	if (error.code !== JSONRPC_ERROR_CODES.rate_limited) return {};
	const data = error.data;
	if (typeof data !== 'object' || data === null) return {};
	const retry_after = (data as { retry_after?: unknown }).retry_after;
	if (typeof retry_after !== 'number' || !(retry_after >= 0)) return {};
	const seconds = Math.ceil(retry_after);
	if (seconds > Number.MAX_SAFE_INTEGER) return {};
	return { 'Retry-After': String(seconds) };
};

/**
 * Map an HTTP status code to a JSON-RPC error code.
 *
 * Returns `internal_error` (-32603) for unrecognized status codes.
 */
export const http_status_to_jsonrpc_error_code = (status: number): JsonrpcErrorCode =>
	HTTP_STATUS_TO_JSONRPC_ERROR_CODE[status] ?? JSONRPC_ERROR_CODES.internal_error;

/**
 * Reverse map of `JSONRPC_ERROR_CODES` — JSON-RPC error code → name.
 *
 * Used by REST emitters that need a stable string identifier for the
 * code in their flat-shape error body (`{error: '<name>', ...}`)
 * without inventing a separate vocabulary. Built once at module load
 * from the canonical `JSONRPC_ERROR_CODES` map so the two cannot drift.
 *
 * Consumer-defined codes outside the standard taxonomy are not present —
 * registering one with `register_jsonrpc_error_code` gives it a status, not
 * a name; `jsonrpc_error_code_to_name` falls back to `'internal_error'` so the
 * REST shape always carries some reason rather than `undefined`.
 */
export const JSONRPC_ERROR_CODE_TO_NAME: Readonly<Record<number, JsonrpcErrorName>> = Object.freeze(
	Object.fromEntries(
		(Object.entries(JSONRPC_ERROR_CODES) as Array<[JsonrpcErrorName, JsonrpcErrorCode]>).map(
			([name, code]) => [code as number, name]
		)
	)
);

/**
 * Map a JSON-RPC error code to its canonical name (`'not_found'`,
 * `'forbidden'`, etc.). Falls back to `'internal_error'` for codes
 * outside the standard taxonomy so REST emitters that read this for
 * their `error` field always have a stable string to emit.
 */
export const jsonrpc_error_code_to_name = (code: JsonrpcErrorCode): JsonrpcErrorName =>
	JSONRPC_ERROR_CODE_TO_NAME[code as number] ?? 'internal_error';
