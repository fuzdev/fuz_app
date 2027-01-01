import '../assert_dev_env.ts';

/**
 * The request target conformance table: how both spines decode what a matched
 * route reads of the request target — the query string and the path params —
 * and what a request carrying a given target observably answers, the routing
 * of its method and path included.
 *
 * `request_target_conformance.json` (beside this module) has three sections:
 *
 * - **query** — `{name, query, read}`: the raw query string (the text after
 *   `?`, or `null` for a target with none) and what the strict query reader
 *   (`http/request_target.ts`, the Rust `fuz_http::request_target`) reads of
 *   it — `{"pairs": [[name, value], …]}`, every pair in order, or
 *   `{"refused": reason}` (`PercentDecodeError`).
 * - **param** — `{name, segment, read}`: one raw path segment and what the
 *   strict segment reader reads of it — `{"value": text}` or
 *   `{"refused": reason}`.
 * - **wire** — a request sent over a raw socket with its method and target written as
 *   is, and what its answer carries (`RequestTargetConformanceWireRow`). `expect` never
 *   pins a whole JSON body or the DEV-only `issues`.
 *
 * A wire target names a route with a `{placeholder}`
 * (`REQUEST_TARGET_CONFORMANCE_PLACEHOLDERS`) or writes its path out, as the fact-route and
 * dot-segment rows do.
 *
 * The legs: the TS unit test over the readers (`src/test/http/`), the Rust
 * unit test beside `fuz_http::request_target` over a byte-identical copy of
 * the file, and `request_target_conformance_wire.ts`, sending each wire row to
 * a live backend. Edited by hand, never generated.
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import {
	array,
	boolean,
	integer,
	literal,
	max_length,
	min_length,
	nullable,
	number,
	object,
	literals,
	optional,
	parse_or_throw,
	pipe,
	string,
	union,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { PERCENT_DECODE_ERRORS } from '../../http/request_target.ts';
import { RUNTIME_REFUSALS, type GatingCapability } from './capabilities.ts';

/** A refusal in the table: the reader's `PercentDecodeError`. */
export const RequestTargetConformanceRefused = object({ refused: literals(PERCENT_DECODE_ERRORS) });
export type RequestTargetConformanceRefused = Infer<typeof RequestTargetConformanceRefused>;

export const RequestTargetConformanceQueryRow = object({
	name: string,
	query: nullable(string),
	read: union([
		object({ pairs: array(pipe(array(string), min_length(2), max_length(2))) }),
		RequestTargetConformanceRefused
	])
});
export type RequestTargetConformanceQueryRow = Infer<typeof RequestTargetConformanceQueryRow>;

export const RequestTargetConformanceParamRow = object({
	name: string,
	segment: string,
	read: union([object({ value: string }), RequestTargetConformanceRefused])
});
export type RequestTargetConformanceParamRow = Infer<typeof RequestTargetConformanceParamRow>;

/**
 * Who sends a wire row: the keeper's session cookie, no credential, or the
 * session cookie's name with a value that doesn't verify — the cookie the
 * session middleware clears under the auth scope.
 */
export const REQUEST_TARGET_CONFORMANCE_PRINCIPALS = [
	'keeper_session',
	'none',
	'invalid_session'
] as const;

/** The backend capabilities a wire row may require. */
export const REQUEST_TARGET_CONFORMANCE_REQUIREMENTS = [
	'ws',
	'sse',
	'account_status',
	'fact_serving',
	'fact_serving_admin_hash',
	'spine_fallback'
] as const satisfies ReadonlyArray<GatingCapability>;

/** The media types a wire row may pin on a bodiless answer: JSON, or plain text. */
export const REQUEST_TARGET_CONFORMANCE_MEDIA = ['json', 'text'] as const;

/**
 * What a wire row's answer must carry.
 *
 * The wire leg doesn't read `text`, `error` or `jsonrpc` of a `HEAD` answer, nor of an
 * upgrade refusal with an empty body where `BackendCapabilities.ws_refusal_body` is
 * `false`. On an upgrade that expects a `101` it reads the status alone.
 */
export const RequestTargetConformanceExpect = object({
	status: pipe(number, integer),
	/** The REST error body's `error` code. */
	error: optional(string),
	/**
	 * The JSON-RPC envelope: its `id`, which pins how an echoed value was decoded, and on an
	 * error its `code` and `data.reason`.
	 */
	jsonrpc: optional(
		object({
			id: union([string, number, literal(null)]),
			code: optional(pipe(number, integer)),
			reason: optional(string)
		})
	),
	/**
	 * The `Allow` header's methods, compared as a set (a router orders them its
	 * own way); `[]` is an answer with no `Allow`.
	 */
	allow: optional(array(string)),
	/** The body byte for byte, under a `text/plain` `Content-Type`. */
	text: optional(string),
	/** The `Content-Type`'s kind, for an answer with no body to read — a `HEAD`'s. */
	media: optional(literals(REQUEST_TARGET_CONFORMANCE_MEDIA)),
	/** Whether the answer clears the session cookie (`true`) or leaves it alone (`false`). */
	clears_session: optional(boolean)
});
export type RequestTargetConformanceExpect = Infer<typeof RequestTargetConformanceExpect>;

export const RequestTargetConformanceWireRow = object({
	name: string,
	method: string,
	target: string,
	as: literals(REQUEST_TARGET_CONFORMANCE_PRINCIPALS),
	/** An `Origin` line to send; none when absent. */
	origin: optional(string),
	/** The `Host` to send in place of the backend's own. */
	host: optional(string),
	/**
	 * Header lines to send as written (`name: value`), such as a `POST`'s
	 * `Content-Type`, so the row reaches the router and not a content-type gate.
	 */
	headers: optional(array(string)),
	/** Whether to send the request as a WebSocket upgrade. */
	upgrade: optional(boolean),
	/** The capabilities a backend must declare, every one, to be sent the row. */
	requires: optional(pipe(array(literals(REQUEST_TARGET_CONFORMANCE_REQUIREMENTS)), min_length(1))),
	expect: RequestTargetConformanceExpect,
	/**
	 * The answer on a backend whose runtime resolves dot segments before the
	 * app sees the request (`BackendCapabilities.runtime_resolves_dot_segments`);
	 * `expect` is then the answer where the path reaches the router raw.
	 */
	expect_where_dot_segments_resolved: optional(RequestTargetConformanceExpect),
	/**
	 * The runtime traits the row meets before the app runs: a backend declaring
	 * one (`BackendCapabilities.runtime_refusals`) answers the runtime's bodiless
	 * `400` in place of either answer above.
	 */
	runtime_refusals: optional(pipe(array(literals(RUNTIME_REFUSALS)), min_length(1))),
	note: optional(string)
});
export type RequestTargetConformanceWireRow = Infer<typeof RequestTargetConformanceWireRow>;

export const RequestTargetConformance = object({
	query: pipe(array(RequestTargetConformanceQueryRow), min_length(1)),
	param: pipe(array(RequestTargetConformanceParamRow), min_length(1)),
	wire: pipe(array(RequestTargetConformanceWireRow), min_length(1))
});
export type RequestTargetConformance = Infer<typeof RequestTargetConformance>;

/** The placeholder names a wire target may use, each written `{name}` in the table. */
export const REQUEST_TARGET_CONFORMANCE_PLACEHOLDERS = [
	'rpc_path',
	'ws_path',
	'account_status_path',
	'account_login_path',
	'sse_path',
	'health_path'
] as const;

export type RequestTargetConformancePlaceholder =
	(typeof REQUEST_TARGET_CONFORMANCE_PLACEHOLDERS)[number];

/** The value each placeholder takes on one backend. */
export type RequestTargetConformancePlaceholders = Readonly<
	Record<RequestTargetConformancePlaceholder, string>
>;

/** The committed table, resolved relative to this module. */
export const REQUEST_TARGET_CONFORMANCE_URL: URL = new URL(
	'./request_target_conformance.json',
	import.meta.url
);

/**
 * Read and parse the committed table, and check every row name is unique
 * within its section.
 *
 * @throws Error when the file is off the schema, or a section repeats a name
 */
export const load_request_target_conformance = (): RequestTargetConformance => {
	const table = parse_or_throw(
		RequestTargetConformance,
		JSON.parse(readFileSync(REQUEST_TARGET_CONFORMANCE_URL, 'utf8'))
	);
	for (const [section, rows] of Object.entries(table)) {
		const names = new Set<string>();
		for (const row of rows as ReadonlyArray<{ name: string }>) {
			if (names.has(row.name)) {
				throw new Error(`request target conformance: '${row.name}' twice in \`${section}\``);
			}
			names.add(row.name);
		}
	}
	return table;
};

const PLACEHOLDER_REGEX = /\{([a-z_]+)\}/g;

/**
 * Fill a wire target's `{placeholders}`.
 *
 * @throws Error on a placeholder this backend has no value for
 */
export const fill_request_target_conformance_placeholders = (
	target: string,
	placeholders: RequestTargetConformancePlaceholders
): string =>
	target.replace(PLACEHOLDER_REGEX, (_match, name: string) => {
		if (!Object.hasOwn(placeholders, name)) {
			throw new Error(`unknown request target conformance placeholder {${name}}`);
		}
		return placeholders[name as RequestTargetConformancePlaceholder];
	});
