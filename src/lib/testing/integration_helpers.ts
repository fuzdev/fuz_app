import './assert_dev_env.ts';

/**
 * Helpers the integration suites share: route lookup, response checks, skip lists, and
 * the principal a generated request calls as.
 *
 * @module
 */

import { assert, test, type TestFunction } from 'vitest';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import type { RouteSpec, RouteMethod } from '../http/route_spec.ts';
import { is_null_schema } from '../http/schema_helpers.ts';
import { get_route_error_map, type RouteErrorMap } from '../http/route_errors.ts';
import { is_public_auth, type RouteAuth } from '../http/auth_shape.ts';
import {
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_CREDENTIAL_TYPE_REQUIRED,
	ERROR_METHOD_NOT_ALLOWED,
	ERROR_ROUTE_NOT_FOUND,
	NOT_FOUND_TEXT,
	REST_FORBIDDEN_HOST,
	REST_FORBIDDEN_ORIGIN,
	REST_INVALID_CONTENT_LENGTH,
	REST_PAYLOAD_TOO_LARGE
} from '../http/error_schemas.ts';
import { ROLE_ADMIN } from '../auth/role_schema.ts';
import type { TestAccount } from './test_app.ts';
import { create_test_request_headers } from './test_origin.ts';
import {
	find_mounted_route,
	is_json_response,
	to_mounted_routes,
	type MountedRoute
} from '../http/route_error_check.ts';
import { assert_error_response_declared } from './assertions.ts';
import type { RpcTestTransport } from './rpc_helpers.ts';

/** Each spec list's compiled routes, so a list is compiled once. */
const mounted_routes_cache: WeakMap<
	ReadonlyArray<RouteSpec>,
	Array<MountedRoute<RouteSpec>>
> = new WeakMap();

/**
 * A request path as the assembled server routes it: the URL's pathname (a
 * query string dropped, `.` and `..` segments resolved, as the TS runtimes
 * resolve them), nothing percent-decoded (`get_request_path`).
 */
const to_hono_path = (path: string): string => new URL(path, 'http://localhost').pathname;

/**
 * Find the route spec a request reaches: the first in list order whose method and path
 * template match, as Hono dispatches. A `HEAD` matches the `GET` routes.
 *
 * A template with a param or `*` segment passed as the path (`/api/things/:id`) finds its
 * own route first, whatever the order.
 *
 * `specs` is compiled on its first lookup, so a route added to the same array later isn't
 * matched by a concrete path.
 *
 * The hono-free counterpart of `create_route_lookup`, which the DEV error check uses.
 *
 * @param specs - the route specs, in mount order
 * @param path - the request path, read as its pathname with nothing percent-decoded, or a
 *   route's template
 */
export const find_route_spec = (
	specs: Array<RouteSpec>,
	method: string,
	path: string
): RouteSpec | undefined => {
	// a template names its own spec; only a whole param or wildcard segment
	// makes one, as a concrete path can hold a `:` mid-segment
	if (path.split('/').some((segment) => segment === '*' || segment.startsWith(':'))) {
		const read_method = method === 'HEAD' ? 'GET' : method;
		const own = specs.find((s) => s.method === read_method && s.path === path);
		if (own) return own;
	}
	let routes = mounted_routes_cache.get(specs);
	if (!routes) {
		routes = to_mounted_routes(specs, (spec) => spec);
		mounted_routes_cache.set(specs, routes);
	}
	return find_mounted_route(routes, method, to_hono_path(path));
};

/**
 * The path suffixes `find_auth_route` accepts. The account status route is REST too and
 * isn't among them. Sessions, tokens, admin operations and role grants are RPC methods.
 */
export const rest_auth_route_suffixes = [
	'/login',
	'/logout',
	'/password',
	'/signup',
	'/bootstrap'
] as const;
export type RestAuthRouteSuffix = (typeof rest_auth_route_suffixes)[number];

/**
 * Find a REST auth route by its path suffix and method, whatever prefix the consumer
 * mounts it under (`/api/account/login`, `/api/auth/login`). The first in list order wins.
 *
 * @throws Error when `suffix` isn't one of `rest_auth_route_suffixes`
 */
export const find_auth_route = (
	specs: Array<RouteSpec>,
	suffix: RestAuthRouteSuffix,
	method: RouteMethod
): RouteSpec | undefined => {
	if (!rest_auth_route_suffixes.includes(suffix)) {
		throw new Error(
			`find_auth_route: unknown suffix ${JSON.stringify(
				suffix
			)} — expected one of ${rest_auth_route_suffixes.join(', ')}. Use rpc_call for RPC methods.`
		);
	}
	return specs.find((s) => s.method === method && s.path.endsWith(suffix));
};

/**
 * Refuse a skip-list entry that names nothing on the surface, at collection.
 * A route, method or output renamed or removed would otherwise leave its
 * entry behind to skip whatever takes the name next, and a typo would skip
 * nothing while reading as a skip.
 *
 * @param owner - the suite or helper the option belongs to, for the message
 * @param known - every key an entry may name
 * @param noun - what a key names, e.g. `'a route on the surface'`
 * @throws Error on the first entry not in `known`
 */
export const assert_skip_entries_known = (
	owner: string,
	field: string,
	entries: Iterable<string> | undefined,
	known: ReadonlySet<string>,
	noun: string
): void => {
	if (!entries) return;
	for (const entry of entries) {
		if (!known.has(entry)) {
			throw new Error(`${owner}: ${field} names '${entry}', which is not ${noun}`);
		}
	}
};

/**
 * Register `fn` as a test, or, when `skip_reason` is a string, as a skipped
 * test named with the reason — so a test whose subject is missing, known at
 * collection, reports a skip with its reason rather than passing empty.
 *
 * @param skip_reason - why the test can't run, or `null` to run it
 */
export const test_or_skip = (name: string, skip_reason: string | null, fn: TestFunction): void => {
	if (skip_reason === null) test(name, fn);
	else test.skip(`${name} (${skip_reason})`, fn);
};

/**
 * The codes the middleware gates refuse with: the origin check's, the host gate's and the
 * body limit's. The integration suite leaves them out of its error coverage, since
 * `describe_middleware_gate_tests` probes them, all but the unreadable length over a socket.
 */
export const MIDDLEWARE_GATE_ERROR_CODES: ReadonlyArray<string> = [
	REST_FORBIDDEN_ORIGIN.code,
	REST_FORBIDDEN_HOST.code,
	REST_PAYLOAD_TOO_LARGE.code,
	REST_INVALID_CONTENT_LENGTH.code
];

/**
 * Whether the standard integration suite counts a route in its error coverage, and
 * `describe_middleware_gate_tests` probes it: one whose path ends in `/login`, `/logout`,
 * `/password` or `/signup`, or is the RPC endpoint's. An admin-role route never counts.
 */
export const is_standard_integration_route = (spec: RouteSpec, rpc_path: string): boolean => {
	if (spec.auth.roles?.includes('admin') ?? false) return false;
	const rest_suffixes = ['/login', '/logout', '/password', '/signup'];
	if (rest_suffixes.some((suffix) => spec.path.endsWith(suffix))) return true;
	return spec.path === rpc_path;
};

/**
 * Check a response against the route it answers, the one `find_route_spec` finds.
 *
 * - A JSON body of a 2xx has to parse against `spec.output`.
 * - A JSON body of an error status has to be one the route's error map declares
 *   (`check_route_error`, which names what it accepts undeclared).
 * - A body that isn't JSON passes only where no schema applies: a 2xx on a route with a
 *   null output, or a status the map doesn't declare.
 * - An answer the server gives for no route never passes, whatever the route declares: a
 *   405, the `route_not_found` 404, or the plain `NOT_FOUND_TEXT` 404.
 *
 * A body is JSON when its `Content-Type` says so (`is_json_response`) and it parses. It is
 * read through a clone, so it has to be unread and stays so.
 *
 * @param route_error_maps - `AppSurfaceSpec.route_error_maps`. Without it an error that
 *   only a middleware declares fails as undeclared.
 * @throws Error when no route matches, or the response fails a check
 */
export const assert_response_matches_spec = async (
	route_specs: Array<RouteSpec>,
	method: string,
	path: string,
	response: Response,
	route_error_maps?: ReadonlyMap<string, RouteErrorMap> | null
): Promise<void> => {
	const spec = find_route_spec(route_specs, method, path);
	if (!spec) {
		throw new Error(`No route spec found for ${method} ${path}`);
	}

	await assert_route_answered(method, path, response);

	// the DEV error check's gate: only a JSON response has a body to check
	let body: unknown;
	let parsed = false;
	if (is_json_response(response)) {
		try {
			body = await response.clone().json();
			parsed = true;
		} catch {
			// a body claiming JSON that isn't — read as non-JSON below
		}
	}
	if (!parsed) {
		if (response.ok && !is_null_schema(spec.output)) {
			throw new Error(
				`${method} ${path} (${response.status}) returned non-JSON but has output schema`
			);
		}
		if (!response.ok) {
			if (get_route_error_map(route_error_maps, spec).schemas[response.status]) {
				throw new Error(
					`${method} ${path} (${
						response.status
					}) returned non-JSON but has error schema for status ${response.status}`
				);
			}
		}
		return;
	}

	if (response.ok) {
		const result = parse(spec.output, body);
		if (!result.ok) {
			throw new Error(
				`Output schema mismatch for ${method} ${path} (${response.status}): ${JSON.stringify(
					result.issues
				)}`
			);
		}
	} else {
		await assert_error_response_declared(
			get_route_error_map(route_error_maps, spec),
			spec.jsonrpc ?? false,
			response,
			`${method} ${path}`
		);
	}
};

/** Throw on an answer for no route, the ones `assert_response_matches_spec` lists. */
const assert_route_answered = async (
	method: string,
	path: string,
	response: Response
): Promise<void> => {
	const unmounted = `${method} ${path} (${response.status}) was answered by no route — the backend doesn't mount it`;
	if (response.status === 405) throw new Error(`${unmounted}: ${ERROR_METHOD_NOT_ALLOWED}`);
	if (response.status !== 404) return;
	const text = await response.clone().text();
	if (is_json_response(response)) {
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			return;
		}
		if ((body as { error?: unknown } | null)?.error === ERROR_ROUTE_NOT_FOUND) {
			throw new Error(`${unmounted}: ${ERROR_ROUTE_NOT_FOUND}`);
		}
	} else if (text === NOT_FOUND_TEXT) {
		throw new Error(`${unmounted}: ${JSON.stringify(NOT_FOUND_TEXT)}`);
	}
};

/** Fragments no field name of an error body may contain, in any case. */
const LEAKY_FIELD_PATTERNS = [
	'stack',
	'trace',
	'sql',
	'query',
	'internal',
	'password',
	'hash',
	'secret',
	'token'
];

/**
 * Assert that an error body, or a field of one, shows no sign of leaked internals:
 *
 * - no top-level field name contains one of a list of fragments, such as `stack`, `sql`
 *   or `token`
 * - its JSON text holds no `node_modules`, no `.ts:` before a line number, and no `at `,
 *   the start of a stack frame
 *
 * A nested object's field names aren't checked: pass that object on its own. The `at `
 * check is a bare substring, so a message such as `must be at least 8` fails too.
 *
 * @param context - what leads each failure message
 */
export const assert_no_error_info_leakage = (body: unknown, context: string): void => {
	// an absent field has no JSON text: `JSON.stringify(undefined)` is `undefined`
	const body_str = (JSON.stringify(body) as string | undefined) ?? '';
	if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
		for (const pattern of LEAKY_FIELD_PATTERNS) {
			// check field names (not values — 'error' legitimately contains error codes)
			for (const key of Object.keys(body)) {
				assert.ok(
					!key.toLowerCase().includes(pattern),
					`${context}: error response field '${key}' matches leaky pattern '${pattern}'`
				);
			}
		}
	}
	assert.ok(
		!body_str.includes('node_modules'),
		`${context}: error response contains node_modules path`
	);
	assert.ok(!body_str.includes('at '), `${context}: error response contains stack trace`);
	assert.ok(!/\.ts:\d+/.test(body_str), `${context}: error response contains .ts file reference`);
};

/** Assert that a 429's `Retry-After` header is the body's `retry_after` rounded up. */
export const assert_rate_limit_retry_after_header = (
	response: Response,
	body: { retry_after: number }
): void => {
	const header = response.headers.get('Retry-After');
	assert.ok(header, 'Missing Retry-After header on 429 response');
	const header_value = Number(header);
	assert.ok(!Number.isNaN(header_value), `Retry-After header is not a number: ${header}`);
	assert.strictEqual(
		header_value,
		Math.ceil(body.retry_after),
		`Retry-After header (${header_value}) should equal ceil(retry_after) (${Math.ceil(
			body.retry_after
		)})`
	);
};

// --- Data exposure helpers ---

/** Field names that must never appear in any HTTP response body. */
export const sensitive_field_blocklist: ReadonlyArray<string> = ['password_hash', 'token_hash'];

/**
 * Field names the data exposure suite refuses by default in the output of a route a
 * non-admin can reach. RPC and WebSocket outputs may carry them, as a cell's does.
 */
export const admin_only_field_blocklist: ReadonlyArray<string> = ['updated_by', 'created_by'];

/** Every property name in a parsed JSON value, at any depth. */
export const collect_json_keys_recursive = (value: unknown): Set<string> => {
	const keys = new Set<string>();
	const walk = (v: unknown): void => {
		if (v === null || v === undefined || typeof v !== 'object') return;
		if (Array.isArray(v)) {
			for (const item of v) walk(item);
			return;
		}
		for (const [key, val] of Object.entries(v as Record<string, unknown>)) {
			keys.add(key);
			walk(val);
		}
	};
	walk(value);
	return keys;
};

/** Assert that no property of a parsed JSON body, at any depth, is named in `blocklist`. */
export const assert_no_sensitive_fields_in_json = (
	body: unknown,
	blocklist: ReadonlyArray<string>,
	context: string
): void => {
	const keys = collect_json_keys_recursive(body);
	for (const field of blocklist) {
		assert.ok(!keys.has(field), `${context}: response contains blocklisted field '${field}'`);
	}
};

/** The keeper's header builders, which `TestApp` and `TestFixture` both have. */
export interface KeeperHeaderProvider {
	create_session_headers: (extra?: Record<string, string>) => Record<string, string>;
	create_bearer_headers: (extra?: Record<string, string>) => Record<string, string>;
	create_daemon_token_headers: (extra?: Record<string, string>) => Record<string, string>;
}

/**
 * Who a generated request calls as (`pick_auth_principal`), and the credential it sends:
 * none for `'public'`, the keeper's daemon token for `'daemon_token'`, and a session of the
 * admin account, the keeper or the authed account for the rest.
 */
export type AuthPrincipal = 'public' | 'daemon_token' | 'admin' | 'keeper' | 'authed';

/**
 * Pick the principal a generated request calls as, the first that fits its declared auth:
 *
 * - `'public'` for a public route or method
 * - `'daemon_token'` where `credential_types` lists it
 * - `'admin'` where `roles` has the admin role
 * - `'keeper'` for any other role
 * - `'authed'` for the rest
 *
 * The last three send a session, so an auth that admits `'api_token'` alone refuses them
 * with a 403. So does a role the keeper lacks.
 */
export const pick_auth_principal = (auth: RouteAuth): AuthPrincipal => {
	if (is_public_auth(auth)) return 'public';
	if (auth.credential_types?.includes('daemon_token')) return 'daemon_token';
	if (auth.roles?.length) return auth.roles.includes(ROLE_ADMIN) ? 'admin' : 'keeper';
	return 'authed';
};

/** The request headers carrying a principal's credential, none for `'public'`. */
export const to_principal_headers = (
	principal: AuthPrincipal,
	keeper: KeeperHeaderProvider,
	authed_account: TestAccount,
	admin_account: TestAccount
): Record<string, string> => {
	switch (principal) {
		case 'public':
			return create_test_request_headers();
		case 'daemon_token':
			return keeper.create_daemon_token_headers();
		case 'admin':
			return admin_account.create_session_headers();
		case 'keeper':
			return keeper.create_session_headers();
		case 'authed':
			return authed_account.create_session_headers();
	}
};

/** The two transports a fixture offers, as `to_principal_transport` reads them. */
export interface PrincipalTransports {
	readonly transport: RpcTestTransport;
	readonly fresh_transport: (options?: { readonly origin?: string | null }) => RpcTestTransport;
}

/**
 * The fixture transport to send a principal's request through, so that it carries that
 * principal's credential and no other. Cross-process, `fixture.transport` adds the keeper's
 * session cookie to a request that names no credential, and throws on a bearer or daemon
 * token without a `Cookie`.
 *
 * - `'daemon_token'` goes cookie-free and without an `Origin`. The server discards a daemon
 *   token sent with one.
 * - `'public'` goes cookie-free, so the call is anonymous.
 * - `'admin'`, `'keeper'` and `'authed'` go through `fixture.transport`, since the `Cookie`
 *   their headers name (`to_principal_headers`) replaces the jar's.
 */
export const to_principal_transport = (
	principal: AuthPrincipal,
	fixture: PrincipalTransports
): RpcTestTransport => {
	switch (principal) {
		case 'daemon_token':
			return fixture.fresh_transport({ origin: null });
		case 'public':
			return fixture.fresh_transport();
		case 'admin':
		case 'keeper':
		case 'authed':
			return fixture.transport;
	}
};

/**
 * The request headers for a route's declared auth: those of the principal
 * `pick_auth_principal` picks. Send them through `to_principal_transport`.
 */
export const pick_auth_headers = (
	spec: RouteSpec,
	keeper: KeeperHeaderProvider,
	authed_account: TestAccount,
	admin_account: TestAccount
): Record<string, string> =>
	to_principal_headers(pick_auth_principal(spec.auth), keeper, authed_account, admin_account);

/**
 * Whether a round trip sends a request as a fresh account rather than the shared authed
 * one: a side-effecting request of the `'authed'` principal.
 *
 * A self-service action acts on the caller (`account_delete` with no `account_id`,
 * `account_session_revoke_all`). Such a call can destroy the credential it was sent with,
 * and a later call that needs it would then be refused as unauthenticated.
 *
 * The other principals stay shared: the keeper is one per fixture, and an admin-gated
 * request with generated nil ids targets no existing account.
 *
 * @param side_effects - an action's `side_effects`, or whether a route's method isn't `GET`
 */
export const round_trip_uses_fresh_account = (
	principal: AuthPrincipal,
	side_effects: boolean
): boolean => principal === 'authed' && side_effects;

/**
 * Whether a response refuses the request as unauthenticated: a 401 whose
 * reason is `authentication_required`, or that names no reason. A valid
 * scope-narrowed API token gets that code too, on `GET /api/account/status`. A
 * 401 naming another reason is a handler's own answer to an authenticated call —
 * `invalid_credentials` for a wrong current password — and is not this.
 *
 * @param reason - the refusal's reason: a REST body's `error`, a JSON-RPC
 *   error's `data.reason`
 */
export const is_unauthenticated_refusal = (status: number, reason: unknown): boolean =>
	status === 401 && (reason === undefined || reason === ERROR_AUTHENTICATION_REQUIRED);

/**
 * Whether a response refuses the type of the credential it got: a 403 reading
 * `credential_type_required`. In a round trip, either another credential answered in place
 * of the principal's, or the auth admits `'api_token'` alone, which no principal sends
 * (`pick_auth_principal`).
 *
 * @param reason - the refusal's reason: a REST body's `error`, a JSON-RPC error's
 *   `data.reason`
 */
export const is_credential_type_refusal = (status: number, reason: unknown): boolean =>
	status === 403 && reason === ERROR_CREDENTIAL_TYPE_REQUIRED;
