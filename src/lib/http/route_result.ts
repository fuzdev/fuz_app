/**
 * What a route handler returns: a success (`route_ok`), a failure
 * (`route_fail`), a raw answer described as data (`route_raw`), or an SSE
 * stream (`route_sse`).
 *
 * A handler never builds a `Response`. `apply_route_specs` prepares the
 * response from the result inside any transaction the route runs in, and
 * builds it only once that transaction has ended, through the Hono context
 * (`prepare_route_response`, `emit_route_response`). So the response carries the
 * headers the middleware put on the context, such as the session middleware's
 * clear of a stale cookie. A header the result writes itself replaces one of the
 * same name, except `Set-Cookie`, which a success adds to.
 *
 * A result is plain data, so domain code and shared helpers fail without the
 * Hono context (`return route_fail(REST_ROW_NOT_FOUND)`), and a handler
 * forwards a failure it was handed (`if (!result.ok) return result`).
 *
 * Hono-free: nothing here imports `hono`.
 *
 * @module
 */

import type { SchemaEntries, SchemaEntriesInput } from '@fuzdev/fuz_schema/schema.ts';

import type { RestErrorDef } from './error_schemas.ts';
import type { SseStream } from '../realtime/sse.ts';

export interface RouteOkOptions {
	/**
	 * `Set-Cookie` header values, in order. Formatted by the caller
	 * (`sign_session_cookie`, `format_session_clear_cookie`).
	 */
	readonly set_cookie?: ReadonlyArray<string>;
}

/**
 * A success: `value` is the response body, answered as JSON, at 200 unless a
 * middleware set another status, with `set_cookie`'s lines (`[]` for none).
 */
export interface RouteOk<T> {
	readonly ok: true;
	readonly value: T;
	readonly set_cookie: ReadonlyArray<string>;
}

/** A failure, typed by what reaches the wire: its status, its code, and its body. */
export interface RouteFail<TStatus extends number, TCode extends string, TBody> {
	readonly ok: false;
	readonly status: TStatus;
	readonly code: TCode;
	readonly body: TBody;
	/** The definition the failure was made from, whose `headers` the answer derives. */
	readonly def: RestErrorDef<TStatus, TCode>;
}

/** A raw answer's body, written as given: none, text, bytes, or a byte stream. */
export type RouteRawBody = null | string | Uint8Array | ReadableStream<Uint8Array>;

/** A raw answer's headers by name; a name a response repeats takes a list. */
export type RouteRawHeaders = Readonly<Record<string, string | ReadonlyArray<string>>>;

export interface RouteRawInit {
	/** The status, 200 to 599. */
	readonly status: number;
	/**
	 * The headers, none of `ROUTE_RAW_REFUSED_HEADERS`. A body needs a
	 * `Content-Type`.
	 */
	readonly headers?: RouteRawHeaders;
	/**
	 * The body, `null` for none.
	 *
	 * @default null
	 */
	readonly body?: RouteRawBody;
}

/** A raw answer (`route_raw`): a status, headers, and a body, written as given. */
export interface RouteRaw {
	readonly ok: 'raw';
	readonly status: number;
	readonly headers: RouteRawHeaders;
	readonly body: RouteRawBody;
}

/** An SSE answer (`route_sse`). */
export interface RouteSse {
	readonly ok: 'sse';
	/** Typed to admit a stream of any event type — `SseStream` is contravariant in it. */
	readonly stream: SseStream<never>;
}

/**
 * The header names a raw answer, a failure's derived headers, and
 * `RouteSpec.response_headers` may not hold, lowercase (compared
 * case-insensitively): `Set-Cookie`, which only a success carries
 * (`RouteOkOptions.set_cookie`), and the hop-by-hop names, which are the
 * server's to write — framing, the connection, an upgrade.
 */
export const ROUTE_RAW_REFUSED_HEADERS: ReadonlyArray<string> = Object.freeze([
	'set-cookie',
	'connection',
	'keep-alive',
	'proxy-connection',
	'transfer-encoding',
	'te',
	'trailer',
	'upgrade'
]);

/**
 * A JSON value's type made readonly at every depth: what a handler's
 * `route_ok` value is checked against. `route_ok` infers its value as written
 * (`{ready: true}`, not `{ready: boolean}`), arrays as readonly tuples, which
 * a readonly array of the output's element type accepts. A tuple reads as an
 * array of its elements. An index signature of `unknown` (a `loose_object`'s
 * other keys, a `record(unknown)`) is left out, so a value typed by an
 * interface, which has no index signature, is accepted.
 */
export type ReadonlyJson<T> = unknown extends T
	? T
	: T extends string | number | boolean | bigint | symbol | null | undefined
		? T
		: T extends ReadonlyArray<infer TItem>
			? ReadonlyArray<ReadonlyJson<TItem>>
			: {
					readonly [
						K in keyof T as string extends K ? (unknown extends T[K] ? never : K) : K
					]: ReadonlyJson<T[K]>;
				};

/** Any result a route handler returns. */
export type RouteResult =
	RouteOk<unknown> | RouteFail<number, string, unknown> | RouteRaw | RouteSse;

/** The input side of a definition's body: what `route_fail` builds from it. */
export type RestErrorBodyInput<TDef extends RestErrorDef> =
	TDef extends RestErrorDef<number, infer TCode, infer TFields>
		? { error: TCode } & SchemaEntriesInput<TFields>
		: never;

/** A definition's failure result. Distributes over a union of definitions. */
export type RouteFailOf<TDef extends RestErrorDef> = TDef extends RestErrorDef
	? RouteFail<TDef['status'], TDef['code'], RestErrorBodyInput<TDef>>
	: never;

/**
 * The arguments `route_fail` takes after a definition: none for a bare code,
 * optional fields when every field is optional, required fields when any is.
 */
export type RouteFailFields<TDef extends RestErrorDef> =
	TDef extends RestErrorDef<number, string, infer TFields extends SchemaEntries>
		? keyof TFields extends never
			? []
			: // every field optional: the empty object is a body's fields
				// eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type
				Record<never, never> extends SchemaEntriesInput<TFields>
				? [fields?: SchemaEntriesInput<TFields>]
				: [fields: SchemaEntriesInput<TFields>]
		: never;

/**
 * A success: the route answers `value` as JSON, at 200 unless a middleware set
 * another status.
 *
 * Typed in a handler by the input side of the route's `output` schema
 * (`ReadonlyJson`), and sent as given: the schema's defaults and transforms
 * are not applied.
 */
export const route_ok = <
	// `{} | null` is every value but `undefined`, which is no JSON body
	// eslint-disable-next-line @typescript-eslint/no-empty-object-type
	const T extends {} | null
>(
	value: T,
	options?: RouteOkOptions
): RouteOk<T> => ({ ok: true, value, set_cookie: options?.set_cookie ?? [] });

/**
 * A failure: the route answers `{error: def.code, ...fields}` at `def.status`,
 * with the headers `def` derives from that body, none of which may be
 * `Content-Length` or in `ROUTE_RAW_REFUSED_HEADERS`. An `error` among `fields`
 * is ignored.
 *
 * In a handler, the type checker refuses a failure the route doesn't allow
 * (`RouteHandlerResult`). Allowed are a definition in the route's `errors`, a
 * 401, auth-gate 403 or 429 its `auth` or `rate_limit` derives
 * (`RouteHandlerDerivedErrors`), a catch layer's answer
 * (`ALWAYS_ACCEPTED_ERRORS`), and any definition whose body one of those accepts
 * at the same status and code.
 *
 * In a route's transaction the failure rolls it back, the handler's writes
 * and queued post-commit effects with it; a failure audit row, written on the
 * pool, stays. A write the refusal must keep goes on the pool too.
 */
export const route_fail = <TDef extends RestErrorDef>(
	def: TDef,
	...fields: RouteFailFields<TDef>
): RouteFailOf<TDef> => {
	const body = { error: def.code, ...(fields[0] as object | undefined) };
	// set again, as a wider object's own `error` types as fields
	body.error = def.code;
	return {
		ok: false,
		status: def.status,
		code: def.code,
		body,
		def
	} as unknown as RouteFailOf<TDef>;
};

/**
 * A raw answer, described as data: an empty body, bytes, a stream, a JSON-RPC
 * envelope. A JSON answer of the route's own goes through `route_ok` or
 * `route_fail`.
 *
 * It commits the route's transaction, at an error status too. To roll back,
 * return a `route_fail`.
 *
 * The framework checks it when it prepares the response, inside any
 * transaction the route runs in. A raw answer it refuses throws an error naming
 * the problem, and rolls back. It refuses, among others:
 *
 * - a status outside 200 to 599, or a body on a 204, 205, or 304
 * - a body without a `Content-Type`
 * - a header of `ROUTE_RAW_REFUSED_HEADERS` or of the route's own
 *   `response_headers`, an empty value, or one name twice in any case
 * - a `Content-Length` on a 204 or 205, or one that isn't the size in bytes of
 *   a text or bytes body
 * - a locked stream, or bytes whose buffer is detached or shrank below the view
 *
 * With a null or stream body, a `Content-Length` isn't held to the body's size:
 * an `X-Accel-Redirect` answer sends one with no body.
 *
 * Don't return a stream that was read from and released. The checks can't see
 * it, so the writes commit, and the client can get a 500, or a 200 with part of
 * the body missing.
 *
 * A stream body's `cancel` must release its source — close the file, end the
 * child process. The framework cancels a returned stream it doesn't send
 * (a refused result, a rolled-back transaction, a request already answered, such
 * as by a timeout, or a `HEAD`, which gets the status and headers alone), unless
 * the stream is locked. A stream the handler opens and doesn't return is the
 * handler's to cancel.
 */
export const route_raw = (init: RouteRawInit): RouteRaw => ({
	ok: 'raw',
	status: init.status,
	headers: init.headers ?? {},
	body: init.body ?? null
});

/**
 * An SSE answer: the framework answers with `stream`, which has to be one
 * `RouteContext.open_sse` opened for this request. Any other throws when the
 * response is prepared.
 */
export const route_sse = (stream: SseStream<never>): RouteSse => ({ ok: 'sse', stream });
