/**
 * Whether an error response is one its route declares (`check_route_error`),
 * the rule the DEV error check (`http/dev_route_error_check.ts`) and the test
 * helpers share.
 *
 * Also a route lookup for the test helpers (`to_mounted_routes`,
 * `find_mounted_route`). The DEV check looks routes up with Hono's own router
 * instead (`create_route_lookup`).
 *
 * Hono-free.
 *
 * @module
 */

import { is, parse, type SchemaIssue } from '@fuzdev/fuz_schema/schema.ts';

import {
	REST_INTERNAL_ERROR,
	REST_SERVICE_UNAVAILABLE,
	type RestErrorDef
} from './error_schemas.ts';
import { is_jsonrpc_error_response } from './jsonrpc_helpers.ts';
import type { RouteErrorMap } from './route_errors.ts';

/**
 * The errors any route can answer with undeclared, always accepted by
 * `check_route_error`: the 500 `internal_error` and the 503
 * `service_unavailable`.
 */
export const ALWAYS_ACCEPTED_ERRORS: ReadonlyArray<RestErrorDef> = [
	REST_INTERNAL_ERROR,
	REST_SERVICE_UNAVAILABLE
];

/** Whether an HTTP status is an error status, 400 and up. */
export const is_error_status = (status: number): boolean => status >= 400;

/**
 * Whether a response's `Content-Type` contains `application/json`, in any case.
 * Run it before `check_route_error`, which takes a parsed JSON body.
 */
export const is_json_response = (response: Response): boolean =>
	response.headers.get('Content-Type')?.toLowerCase().includes('application/json') ?? false;

/** What `check_route_error` found of an error response. */
export type RouteErrorCheck =
	| { ok: true }
	| { ok: false; kind: 'undeclared_status' }
	| { ok: false; kind: 'schema_mismatch'; issues: Array<SchemaIssue> };

/**
 * Check a JSON error body against its route's error map: the map has the
 * status, and the body parses against its schema there.
 *
 * Two kinds of body pass undeclared: `ALWAYS_ACCEPTED_ERRORS`, and on a
 * `jsonrpc` route a JSON-RPC error envelope at any status.
 *
 * @param status - an error status (`is_error_status`)
 * @param body - the parsed JSON body
 * @param jsonrpc - whether the route answers JSON-RPC envelopes (`RouteSpec.jsonrpc`)
 */
export const check_route_error = (
	errors: RouteErrorMap,
	status: number,
	body: unknown,
	jsonrpc: boolean
): RouteErrorCheck => {
	// the JSON-RPC endpoint answers its refusals as envelopes, which no REST
	// error definition describes; the dispatch core checks its own outputs
	if (jsonrpc && is_jsonrpc_error_response(body)) return { ok: true };
	if (ALWAYS_ACCEPTED_ERRORS.some((def) => def.status === status && is(def.schema, body))) {
		return { ok: true };
	}
	const schema = errors.schemas[status];
	if (!schema) return { ok: false, kind: 'undeclared_status' };
	const result = parse(schema, body);
	return result.ok ? { ok: true } : { ok: false, kind: 'schema_mismatch', issues: result.issues };
};

/**
 * Format a failed `check_route_error` as one line, without the schema issues:
 * `Undeclared error status (418): GET /path` or
 * `Error schema mismatch (409): GET /path`.
 *
 * @param route - what names the request, `METHOD path`
 */
export const format_route_error_check = (
	check: Exclude<RouteErrorCheck, { ok: true }>,
	status: number,
	route: string
): string =>
	check.kind === 'undeclared_status'
		? `Undeclared error status (${status}): ${route}`
		: `Error schema mismatch (${status}): ${route}`;

// --- route lookup ---

const escape_regexp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A param segment as Hono reads one: `:name`, or `:name{re}` (`getPattern`). */
const PARAM_SEGMENT = /^:([^{}]+)(?:\{(.+)\})?$/;

/** A param segment of a route template, as `parse_route_param` reads it. */
export interface RouteParam {
	/** The name, without the `:`, the pattern, or a trailing `?`. */
	readonly name: string;
	/** The `re` of `:name{re}`, or `null` for a bare `:name`. */
	readonly pattern: string | null;
	/** Whether the segment ends in `?`. */
	readonly optional: boolean;
}

/**
 * Read a template segment as a param: a whole segment `:name` or `:name{re}`,
 * either with a trailing `?`. Only a leading `:` makes a param: `files:upload`
 * is none, and `:x-:y` is one, named `x-:y`.
 *
 * A trailing `?` is read as optional wherever the segment sits. Hono does so
 * only in a template that itself ends in `?`.
 *
 * @param segment - one segment of a template split by `split_route_template`
 * @returns the param, or `null` for a segment that is not one
 */
export const parse_route_param = (segment: string): RouteParam | null => {
	const optional = segment.startsWith(':') && segment.endsWith('?');
	const param = PARAM_SEGMENT.exec(optional ? segment.slice(0, -1) : segment);
	return param ? { name: param[1]!, pattern: param[2] ?? null, optional } : null;
};

/**
 * A template's segments, split on `/` as Hono's `splitRoutingPath` splits them.
 * A `/` inside a `{…}` group doesn't split, and a group ends at its first `}`.
 *
 * A leading `/` is dropped, and a trailing one gives an empty last segment (`/`
 * alone gives `['']`).
 */
export const split_route_template = (template: string): Array<string> => {
	const groups: Array<[string, string]> = [];
	const marked = template.replace(/\{[^}]+\}/g, (group, index: number) => {
		const mark = `@${index}`;
		groups.push([mark, group]);
		return mark;
	});
	const segments = marked.split('/');
	if (segments[0] === '') segments.shift();
	for (let i = groups.length - 1; i >= 0; i--) {
		const [mark, group] = groups[i]!;
		for (let j = segments.length - 1; j >= 0; j--) {
			if (segments[j]!.includes(mark)) {
				segments[j] = segments[j]!.replace(mark, group);
				break;
			}
		}
	}
	return segments;
};

/**
 * The templates an optional param expands to, as Hono's
 * `checkOptionalParameter` expands them: a template ending in `?` that holds a
 * `:` is one template without each optional segment and one with it.
 * `null` for any other template.
 */
const expand_optional_params = (template: string): Array<string> | null => {
	if (!template.endsWith('?') || !template.includes(':')) return null;
	const results: Array<string> = [];
	let base = '';
	for (const segment of template.split('/')) {
		if (segment !== '' && !segment.includes(':')) {
			base += `/${segment}`;
		} else if (segment.includes(':')) {
			if (segment.endsWith('?')) {
				results.push(results.length === 0 && base === '' ? '/' : base);
				base += `/${segment.slice(0, -1)}`;
				results.push(base);
			} else {
				base += `/${segment}`;
			}
		}
	}
	return results.filter((v, i, a) => a.indexOf(v) === i);
};

/**
 * The regexp source of a `{re}` param's pattern, grouped so an alternation
 * stays inside it, as Hono's RegExpRouter reads it.
 */
const to_route_param_source = (pattern: string): string => `(?:${pattern})`;

/**
 * Compile the `re` of a `:name{re}` param to the `RegExp` a value of the param
 * must match, grouped and anchored at both ends, `^(?:re)$`, as
 * `compile_route_path` reads it inside a template. Test it against the raw,
 * percent-encoded value, which is what the server's router matches
 * (`get_request_path`).
 */
export const compile_route_param_pattern = (pattern: string): RegExp =>
	new RegExp(`^${to_route_param_source(pattern)}$`);

/** The regexp source of a template with no optional param. */
const to_route_path_source = (template: string): string => {
	const segments = split_route_template(template);
	let source = '';
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i]!;
		if (segment === '*') {
			// a trailing `/*` is the prefix with anything after it, or nothing
			source += i === segments.length - 1 ? '(?:/.*)?' : '/[^/]+';
			continue;
		}
		const param = PARAM_SEGMENT.exec(segment);
		if (param) {
			source += param[2] ? `/${to_route_param_source(param[2])}` : '/[^/]+';
			continue;
		}
		if (segment.includes('*')) {
			// Hono reads a `*` inside a segment as a wildcard (`/a*` matches `/abc`);
			// refuse it rather than guess its reach
			throw new Error(
				`compile_route_path: ${JSON.stringify(template)} has a \`*\` inside a segment (${JSON.stringify(segment)}), which this lookup does not read`
			);
		}
		source += `/${escape_regexp(segment)}`;
	}
	return source;
};

/**
 * Compile a Hono path template to an anchored `RegExp` over raw request paths,
 * reading it as Hono 4's RegExpRouter does. A segment is one of:
 *
 * - `:name`, one non-empty segment
 * - `:name{re}`, the pattern `re`, which may span segments
 * - `*`, one non-empty segment. As the last segment it is the prefix with
 *   anything after it or nothing, so `/api/*` matches `/api`
 * - literal text, a `:` inside it (`files:upload`) included
 *
 * A template of `*` alone matches every path. One ending in `?` expands its
 * optional params as Hono's `checkOptionalParameter` does. Trailing slashes are
 * strict.
 *
 * Not read right yet: a `re` with a `{n}` quantifier before a `/`
 * (`:x{[0-9]{2}/b}`), which `split_route_template` splits.
 *
 * @param template - the route's path template (`RouteSpec.path`)
 * @throws Error on a literal segment holding a `*` (`/a*`), a wildcard in Hono
 *   that this lookup doesn't read
 */
export const compile_route_path = (template: string): RegExp => {
	if (template === '*') return /^.*$/;
	const expanded = expand_optional_params(template);
	const source = expanded
		? `(?:${expanded.map((t) => (t === '/' ? '/' : to_route_path_source(t))).join('|')})`
		: template === '/'
			? '/'
			: to_route_path_source(template);
	return new RegExp(`^${source}$`);
};

/** A route a request can be matched to: its method, its compiled path, and what the caller keeps beside it. */
export interface MountedRoute<T> {
	readonly method: string;
	readonly pattern: RegExp;
	readonly value: T;
}

/**
 * Compile routes for `find_mounted_route`.
 *
 * @param routes - the routes, in the order they were mounted
 * @param to_value - what to keep beside each route
 */
export const to_mounted_routes = <
	TRoute extends { readonly method: string; readonly path: string },
	T
>(
	routes: ReadonlyArray<TRoute>,
	to_value: (route: TRoute) => T
): Array<MountedRoute<T>> =>
	routes.map((route) => ({
		method: route.method,
		pattern: compile_route_path(route.path),
		value: to_value(route)
	}));

/**
 * The first route in mount order that a request matches, as Hono picks the
 * handler. A `HEAD` matches the `GET` routes, as in Hono.
 *
 * @param method - the request method, uppercase
 * @param path - the raw request path, percent-encoded and without the query
 * @returns the matched route's value, or `undefined` when no route matches
 */
export const find_mounted_route = <T>(
	routes: ReadonlyArray<MountedRoute<T>>,
	method: string,
	path: string
): T | undefined => {
	const read_method = method === 'HEAD' ? 'GET' : method;
	for (const route of routes) {
		if (route.method === read_method && route.pattern.test(path)) return route.value;
	}
	return undefined;
};
