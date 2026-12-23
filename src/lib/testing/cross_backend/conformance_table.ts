import '../assert_dev_env.ts';

/**
 * Table runner for the declarative cross-backend conformance suite.
 *
 * `describe_conformance_table_tests` runs one list of `ConformanceCase` rows
 * over either fixture: in-process (`default_in_process_setup`) or against a
 * spawned backend over real HTTP (`default_cross_process_setup`).
 *
 * A row names a `method`, never a schema. The runner checks a success against
 * the `output` of the method's action spec, or of its `RouteSpec` for a REST
 * auth route (`rest_auth_route_suffixes`). A request is sent as the row has
 * it, unchecked against `input`.
 *
 * Every HTTP response is also held to:
 *
 * - no `FINGERPRINT_HEADERS`
 * - the session cookie effect, `expect.set_cookie` or else none
 *   (`assert_session_cookie`)
 *
 * Given `ws`, the rows a socket can carry run as WebSocket frames instead
 * (`ConformanceTableOptions.ws`).
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import type { AppSurfaceSpec, RpcEndpointSpec } from '../../http/surface.ts';
import type { RouteMethod, RouteSpec } from '../../http/route_spec.ts';
import type { RpcAction } from '../../actions/action_types.ts';
import {
	find_auth_route,
	rest_auth_route_suffixes,
	type RestAuthRouteSuffix
} from '../integration_helpers.ts';
import {
	find_rpc_action,
	headers_to_record,
	parse_rpc_call_result,
	rpc_call_raw,
	create_rpc_request_text,
	resolve_rpc_endpoints_for_setup,
	type RpcEndpointsSuiteOption
} from '../rpc_helpers.ts';
import {
	http_status_to_jsonrpc_error_code,
	jsonrpc_error_code_to_http_status
} from '../../http/jsonrpc_errors.ts';
import type { JsonrpcErrorCode } from '../../http/jsonrpc.ts';
import { TEST_ORIGIN } from '../test_origin.ts';
import { create_admitted_ws_transport } from '../transports/ws_transport.ts';
import { is_response_for, WS_CROSS_PROCESS_TIMEOUT_MS } from '../transports/ws_client.ts';
import {
	type ConformanceActingBinding,
	type ConformanceCase,
	type ConformancePrincipal
} from './conformance_case.ts';
import type { BackendCapabilities } from './capabilities.ts';
import {
	classify_session_cookie_effect,
	filter_session_set_cookies,
	find_session_cookie_mints
} from './session_cookie_effect.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import { xfail_until } from './xfail.ts';
import type { WsEndpointTarget } from './ws_endpoint.ts';
import {
	resolve_conformance_principal,
	type ConformancePrincipalConfig,
	type ResolvedConformancePrincipal
} from './conformance_principal.ts';

export interface ConformanceTableOptions {
	/** The conformance cases to run, in order. */
	readonly cases: ReadonlyArray<ConformanceCase>;
	/** Per-test fixture producer (in-process or cross-process). */
	readonly setup_test: SetupTest;
	/** Surface spec — supplies the `RouteSpec`s for the REST branch. */
	readonly surface_source: AppSurfaceSpec;
	/** Never read. The table gates no row on a capability. */
	readonly capabilities: BackendCapabilities;
	/** The declared RPC endpoints, where a method is looked up first. */
	readonly rpc_endpoints: RpcEndpointsSuiteOption;
	/**
	 * The RPC endpoints the backend live-mounts, for methods kept off the
	 * declared `rpc_endpoints` (cell verbs, opt-in resolvers, `_testing_*`
	 * backdoors). A method resolves from `rpc_endpoints` first and from here
	 * only when the declared surface lacks it, so passing a backend's whole
	 * live mount is fine. Omitted, only declared methods resolve.
	 */
	readonly live_rpc_endpoints?: RpcEndpointsSuiteOption;
	/**
	 * The session cookie's name, which a response's `Set-Cookie` lines are matched
	 * by. The factory form of `rpc_endpoints` is resolved with it too.
	 */
	readonly session_cookie_name: string;
	/** Maps the `role_holder` / `wrong_role` principals to seeded usernames. */
	readonly principals?: ConformancePrincipalConfig;
	/**
	 * Run the cases over a WebSocket at this endpoint instead of HTTP: each RPC
	 * case's principal opens an admitted socket and sends its request as a
	 * frame. Only the cases `is_ws_conformance_case` admits run, and an
	 * equivalence group left with fewer than two of them isn't compared.
	 */
	readonly ws?: WsEndpointTarget;
	/**
	 * The `describe` block's label.
	 *
	 * @default 'conformance table'
	 */
	readonly suite_name?: string;
}

export interface ConformanceRpcEndpointsOptions {
	/** The declared RPC endpoints. */
	readonly rpc_endpoints: RpcEndpointsSuiteOption;
	/** The live-mounted RPC endpoints, for methods off the declared surface. */
	readonly live_rpc_endpoints?: RpcEndpointsSuiteOption;
	/** The session cookie's name — needed to resolve the factory forms. */
	readonly session_cookie_name: string;
}

/**
 * The endpoints a case's RPC method is looked up in: the declared
 * `rpc_endpoints`, then `live_rpc_endpoints`. `find_rpc_action` takes the first
 * match, so a declared method resolves from the declared surface even when the
 * live mount repeats it.
 */
export const resolve_conformance_rpc_endpoints = (
	options: ConformanceRpcEndpointsOptions
): Array<RpcEndpointSpec> => [
	...resolve_rpc_endpoints_for_setup(options.rpc_endpoints, options.session_cookie_name),
	...(options.live_rpc_endpoints
		? resolve_rpc_endpoints_for_setup(options.live_rpc_endpoints, options.session_cookie_name)
		: [])
];

/**
 * Principals that cannot hold a socket, since the upgrade refuses them before any
 * frame. Each authenticates by no credential, but for `scoped_token`, whose
 * narrowed token the upgrade refuses for its scope (`surface:ws_upgrade`).
 */
const WS_UNAVAILABLE_PRINCIPALS: ReadonlySet<ConformancePrincipal> = new Set([
	'anonymous',
	'bearer_browser',
	'malformed_bearer',
	'expired_session',
	'tampered_cookie',
	'wrong_daemon',
	'unknown_bearer',
	'revoked_session',
	'revoked_token',
	'expired_token',
	'scoped_token'
] satisfies Array<ConformancePrincipal>);

/**
 * Whether a case can run over a WebSocket: an RPC method (not a REST auth
 * route), sent as `POST` (a `GET` row pins the HTTP query path), pinning no
 * header value and no session cookie effect (a frame has no headers; an
 * absence pin, `'none'` included, holds vacuously), as a principal that can
 * hold a socket.
 */
export const is_ws_conformance_case = (c: ConformanceCase): boolean =>
	!c.request.method.startsWith('/') &&
	(c.request.verb ?? 'POST') === 'POST' &&
	!Object.values(c.expect.headers ?? {}).some((value) => value !== null) &&
	(c.expect.set_cookie ?? 'none') === 'none' &&
	!WS_UNAVAILABLE_PRINCIPALS.has(c.request.as);

/** Assert each expected field deep-equals the corresponding response field. */
const assert_fields = (actual: unknown, fields: Record<string, unknown>, label: string): void => {
	assert.ok(
		actual !== null && typeof actual === 'object',
		`${label}: expected an object to read fields from, got ${JSON.stringify(actual)}`
	);
	const record = actual as Record<string, unknown>;
	for (const [key, expected] of Object.entries(fields)) {
		// the actual value in the message: chai truncates the values it prints,
		// and an `xfail` row's `fails_with` reads the message
		assert.deepEqual(
			record[key],
			expected,
			`${label}: field '${key}' is ${JSON.stringify(record[key])}`
		);
	}
};

/** Whether `key` is an own property of `value` or of anything nested in it. */
const has_key_anywhere = (value: unknown, key: string): boolean => {
	if (Array.isArray(value)) return value.some((v) => has_key_anywhere(v, key));
	if (value !== null && typeof value === 'object') {
		if (Object.hasOwn(value, key)) return true;
		return Object.values(value as Record<string, unknown>).some((v) => has_key_anywhere(v, key));
	}
	return false;
};

const assert_absent_fields = (
	body: unknown,
	absent: ReadonlyArray<string>,
	label: string
): void => {
	for (const key of absent) {
		assert.ok(
			!has_key_anywhere(body, key),
			`${label}: response must not serialize the sensitive field '${key}' anywhere in its ` +
				`body — a secret column leaked into the wire shape.`
		);
	}
};

/**
 * Response headers that fingerprint the backend or its framework, in lowercase to
 * match the keys of `headers_to_record`. Neither spine sends one, and the runner
 * holds every HTTP response to that, so a framework upgrade that adds `Server` to
 * one spine fails.
 */
export const FINGERPRINT_HEADERS: ReadonlyArray<string> = [
	'server',
	'x-powered-by',
	'www-authenticate'
];

/** Assert a response carries none of the `FINGERPRINT_HEADERS`. */
export const assert_no_fingerprint_headers = (
	headers: Record<string, string>,
	label: string
): void => {
	for (const name of FINGERPRINT_HEADERS) {
		assert.ok(
			!(name in headers),
			`${label}: response leaked backend-fingerprinting header '${name}: ${headers[name]}' — ` +
				`Server / X-Powered-By / WWW-Authenticate must stay absent on both spines.`
		);
	}
};

/**
 * Assert each expected header, by case-insensitive name: a string must equal the
 * header's value, and `null` means the header is absent.
 *
 * @param headers - the response's headers, with lowercased keys
 */
export const assert_expected_headers = (
	headers: Record<string, string>,
	expected: Record<string, string | null>,
	label: string
): void => {
	for (const [name, value] of Object.entries(expected)) {
		const key = name.toLowerCase();
		if (value === null) {
			assert.ok(
				!(key in headers),
				`${label}: header '${name}' expected absent but present as '${headers[key]}'`
			);
		} else {
			assert.strictEqual(headers[key], value, `${label}: header '${name}'`);
		}
	}
};

/**
 * Assert the headers of a case's response: no `FINGERPRINT_HEADERS`, then any
 * `expect.headers`. On the WS leg there are no headers, so it checks nothing.
 */
const assert_response_headers = (headers: Record<string, string>, c: ConformanceCase): void => {
	assert_no_fingerprint_headers(headers, c.name);
	if (c.expect.headers) assert_expected_headers(headers, c.expect.headers, c.name);
};

const is_success_status = (status: number): boolean => status >= 200 && status < 300;

/**
 * Assert what a response does to the session cookie: its `Set-Cookie` lines must
 * classify (`classify_session_cookie_effect`) as the row's `expect.set_cookie`,
 * `'none'` when omitted.
 *
 * Ahead of that, a response that is not 2xx must mint no session cookie, in any
 * shape (`find_session_cookie_mints`). `check_conformance_cases` refuses a
 * non-2xx row expecting a mint, so on a collected row this only names the cause
 * more plainly. It also holds for a row that was never collected.
 *
 * @param cookie_name - the session cookie's name
 */
export const assert_session_cookie = (
	sent: Pick<ConformanceCaseResponse, 'status' | 'set_cookies'>,
	c: ConformanceCase,
	cookie_name: string
): void => {
	if (!is_success_status(sent.status)) {
		const mints = find_session_cookie_mints(sent.set_cookies, cookie_name);
		assert.ok(
			mints.length === 0,
			`${c.name}: a ${sent.status} refusal minted a session cookie — ${JSON.stringify(mints)}`
		);
	}
	const expected = c.expect.set_cookie ?? 'none';
	const actual = classify_session_cookie_effect(sent.set_cookies, cookie_name);
	assert.strictEqual(
		actual,
		expected,
		`${c.name}: session cookie effect (its Set-Cookie lines: ${JSON.stringify(
			filter_session_set_cookies(sent.set_cookies, cookie_name)
		)})`
	);
};

/**
 * What an equivalence group compares of a case's response: the status, and the
 * parsed `body`, which is an RPC success's `result`, an RPC error's
 * `{code, message, data?}`, or a REST response's whole body. The headers are left
 * out, since `Date` and `Set-Cookie` can vary between answers.
 */
interface NormalizedResponse {
	readonly status: number;
	readonly body: unknown;
}

export interface SendConformanceCaseOptions {
	/** The per-test fixture the principal resolves from. */
	readonly fixture: TestFixture;
	/** Surface spec — supplies the `RouteSpec`s for the REST branch. */
	readonly surface_source: AppSurfaceSpec;
	/** Usernames for the `role_holder` / `wrong_role` principals. */
	readonly principals?: ConformancePrincipalConfig;
	/**
	 * The endpoints RPC methods (and the `scoped_token` mint) resolve against —
	 * `resolve_conformance_rpc_endpoints` of the declared and live endpoints.
	 */
	readonly resolved_rpc_endpoints: ReturnType<typeof resolve_rpc_endpoints_for_setup>;
	/** Send the request as a frame on a socket at this endpoint instead of over HTTP. */
	readonly ws?: WsEndpointTarget;
	/**
	 * Headers added to the HTTP request. The principal's win a name clash, except on
	 * a REST row spelling the name in another casing, where both values are sent.
	 * Not sent on the WS leg.
	 */
	readonly request_headers?: Readonly<Record<string, string>>;
}

/** The spec a sent case resolved to — the RPC action, or the REST route. */
export type ConformanceCaseTarget =
	| { readonly kind: 'rpc'; readonly path: string; readonly action: RpcAction }
	| { readonly kind: 'rest'; readonly route: RouteSpec };

/**
 * One case's response, unparsed. `headers` has lowercased keys and holds one of
 * several `Set-Cookie` lines; `set_cookies` has every one, in order. `body` is the
 * whole JSON body, an RPC method's envelope included, and `undefined` for a REST
 * body that is not JSON.
 *
 * Over a WebSocket `body` is the response frame, and `headers` and `set_cookies`
 * are empty. The status is the one the HTTP binding answers for the frame's
 * outcome: `200` for a result, else `jsonrpc_error_code_to_http_status` of its
 * error code, so a row's `expect.status` reads alike on both transports.
 */
export interface ConformanceCaseResponse {
	readonly target: ConformanceCaseTarget;
	readonly status: number;
	readonly headers: Record<string, string>;
	readonly set_cookies: ReadonlyArray<string>;
	readonly body: unknown;
}

/**
 * Resolve a case's principal on `fixture` and send its request, asserting
 * nothing about the response.
 *
 * An HTTP request carries `TEST_ORIGIN` as its `Origin`, unless the principal
 * suppresses it or a header already names one.
 *
 * @throws Error when the case can't be sent as written, such as a method on
 *   neither the RPC endpoints nor the REST auth routes, a principal or `acting`
 *   binding the fixture can't resolve, or a case `is_ws_conformance_case` refuses
 *   given `ws`. Also when an RPC response over HTTP is not JSON.
 */
export const send_conformance_case = async (
	c: ConformanceCase,
	options: SendConformanceCaseOptions
): Promise<ConformanceCaseResponse> => {
	const { fixture, surface_source, principals, resolved_rpc_endpoints, ws, request_headers } =
		options;
	if (ws && !is_ws_conformance_case(c)) {
		throw new Error(
			`conformance: case '${c.name}' cannot run over a WebSocket (is_ws_conformance_case) — ` +
				`filter the cases before sending them on the WS leg.`
		);
	}
	const principal = await resolve_conformance_principal(
		fixture,
		c.request.as,
		principals,
		resolved_rpc_endpoints
	);
	const { transport, suppress_default_origin } = principal;
	const headers = request_headers
		? { ...request_headers, ...principal.headers }
		: principal.headers;
	const { params_json } = c.request;
	if (params_json !== undefined && (c.request.params !== undefined || c.request.acting)) {
		throw new Error(
			`conformance: case '${c.name}' sets params_json, so it can't also set params or acting.`
		);
	}
	const params = c.request.acting
		? bind_acting(c, resolve_acting_binding(c, c.request.acting, fixture, principal))
		: c.request.params;

	if (c.request.method.startsWith('/')) {
		if (params_json !== undefined) {
			throw new Error(
				`conformance: case '${c.name}' sets params_json, which only RPC methods take.`
			);
		}
		const suffix = c.request.method as RestAuthRouteSuffix;
		if (!rest_auth_route_suffixes.includes(suffix)) {
			throw new Error(
				`conformance: REST method '${c.request.method}' is not a known auth-route suffix ` +
					`(${rest_auth_route_suffixes.join(', ')}). Use an RPC method name for RPC actions.`
			);
		}
		const verb: RouteMethod = c.request.verb ?? 'POST';
		const route = find_auth_route(surface_source.route_specs, suffix, verb);
		if (!route) {
			throw new Error(`conformance: no REST route spec for ${verb} ${suffix} on the surface.`);
		}
		const init: RequestInit = {
			method: verb,
			headers: {
				'Content-Type': 'application/json',
				// as `rpc_call_raw` does: an in-process transport adds none of its own
				...(!suppress_default_origin &&
					!new Headers(headers).has('origin') && { origin: TEST_ORIGIN }),
				...headers
			},
			...(verb !== 'GET' && params !== undefined && { body: JSON.stringify(params) })
		};
		const response = await transport(route.path, init);
		const body: unknown = await response.json().catch(() => undefined);
		return {
			target: { kind: 'rest', route },
			status: response.status,
			headers: headers_to_record(response.headers),
			set_cookies: response.headers.getSetCookie(),
			body
		};
	}

	const found = find_rpc_action(resolved_rpc_endpoints, c.request.method);
	if (!found) {
		throw new Error(
			`conformance: RPC method '${c.request.method}' not found on the surface — ` +
				`check the method name or that the action is registered on rpc_endpoints ` +
				`(or, for a method off the declared surface, on live_rpc_endpoints).`
		);
	}
	if (ws) {
		return {
			target: { kind: 'rpc', ...found },
			...(await send_ws_frame(c.request.method, params, params_json, principal, ws))
		};
	}
	const raw = await rpc_call_raw({
		app: transport,
		path: found.path,
		method: c.request.method,
		params,
		...(params_json !== undefined && { params_json }),
		headers,
		...(c.request.verb && { verb: c.request.verb }),
		...(suppress_default_origin && { suppress_default_origin: true })
	});
	return { target: { kind: 'rpc', ...found }, ...raw };
};

/**
 * The request id the WS leg sends under — the id the HTTP leg's
 * `rpc_call_raw` sends by default, so the two envelopes read alike.
 */
const CONFORMANCE_REQUEST_ID = 'test';

/**
 * Open an admitted socket as the principal, send one request frame, and read
 * its response frame: the WS leg of `send_conformance_case`.
 *
 * The upgrade always names the principal's own actor as `?acting=`, since a
 * multi-actor account's upgrade without one is refused 400 `actor_required`. A
 * frame's actor comes from its own `acting`, not from the upgrade's.
 *
 * A close error is dropped, since a request that revokes its own credential closes
 * the socket after its reply.
 */
const send_ws_frame = async (
	method: string,
	params: unknown,
	params_json: string | undefined,
	principal: ResolvedConformancePrincipal,
	ws: WsEndpointTarget
): Promise<Omit<ConformanceCaseResponse, 'target'>> => {
	const client = await create_admitted_ws_transport({
		base_url: ws.base_url,
		ws_path:
			principal.actor_id === undefined
				? ws.ws_path
				: `${ws.ws_path}?acting=${encodeURIComponent(principal.actor_id)}`,
		cookies: [],
		headers: principal.headers,
		origin: principal.suppress_default_origin ? null : (ws.origin ?? ws.base_url),
		default_timeout_ms: WS_CROSS_PROCESS_TIMEOUT_MS
	});
	try {
		if (params_json === undefined) {
			const frame: Record<string, unknown> = {
				jsonrpc: '2.0',
				id: CONFORMANCE_REQUEST_ID,
				method
			};
			if (params !== undefined && params !== null) frame.params = params;
			await client.send(frame);
		} else {
			await client.send_text(create_rpc_request_text(method, params_json, CONFORMANCE_REQUEST_ID));
		}
		const body = await client.wait_for<{ error?: { code?: unknown } }>(
			is_response_for(CONFORMANCE_REQUEST_ID)
		);
		const code = body.error?.code;
		const status =
			body.error === undefined
				? 200
				: typeof code === 'number'
					? jsonrpc_error_code_to_http_status(code as JsonrpcErrorCode)
					: 500;
		return { status, headers: {}, set_cookies: [], body };
	} finally {
		await client.close().catch(() => {});
	}
};

/**
 * The actor id a case's `acting` binding names on this fixture.
 *
 * @throws Error when the binding names an actor the fixture or principal lacks
 */
const resolve_acting_binding = (
	c: ConformanceCase,
	binding: ConformanceActingBinding,
	fixture: TestFixture,
	principal: ResolvedConformancePrincipal
): string => {
	switch (binding) {
		case 'principal':
			if (principal.actor_id === undefined) {
				throw new Error(
					`conformance: case '${c.name}' binds acting to its principal, but '${c.request.as}' ` +
						`presents no account to take an actor from.`
				);
			}
			return principal.actor_id;
		case 'extra_actor': {
			const extra = fixture.extra_actors[0];
			if (!extra) {
				throw new Error(
					`conformance: case '${c.name}' binds acting to the keeper's extra actor, but the ` +
						`fixture seeds none — declare extra_actors at setup.`
				);
			}
			return extra.id;
		}
		case 'keeper_actor':
			return fixture.actor.id;
	}
};

/** A case's params with `acting` set to `actor_id`. */
const bind_acting = (c: ConformanceCase, actor_id: string): Record<string, unknown> => {
	const { params } = c.request;
	if (params === undefined) return { acting: actor_id };
	if (params === null || typeof params !== 'object' || Array.isArray(params)) {
		throw new Error(
			`conformance: case '${c.name}' binds acting, so its params must be an object or omitted.`
		);
	}
	if ('acting' in params) {
		throw new Error(
			`conformance: case '${c.name}' binds acting and also sets params.acting — pick one.`
		);
	}
	return { ...params, acting: actor_id };
};

/** Send one case and assert its expectations, returning what an equivalence group compares. */
const run_case = async (
	c: ConformanceCase,
	options: ConformanceTableOptions,
	resolved_rpc_endpoints: ReturnType<typeof resolve_rpc_endpoints_for_setup>
): Promise<NormalizedResponse> => {
	const sent = await send_conformance_case(c, {
		fixture: await options.setup_test(),
		surface_source: options.surface_source,
		...(options.principals && { principals: options.principals }),
		resolved_rpc_endpoints,
		...(options.ws && { ws: options.ws })
	});
	assert_response_headers(sent.headers, c);
	// a frame carries no headers, so the cookie assertions are the HTTP legs'
	if (!options.ws) assert_session_cookie(sent, c, options.session_cookie_name);

	const normalized =
		sent.target.kind === 'rest'
			? assert_rest_case(c, sent.target.route, sent)
			: assert_rpc_case(c, sent.target.action, sent);

	// a sensitive column must not appear anywhere in the body, a refusal's included
	if (c.expect.absent_fields) {
		assert_absent_fields(normalized.body, c.expect.absent_fields, c.name);
	}
	return normalized;
};

const assert_rpc_case = (
	c: ConformanceCase,
	action: RpcAction,
	sent: ConformanceCaseResponse
): NormalizedResponse => {
	const res = parse_rpc_call_result(sent, c.request.method);

	if (is_success_status(c.expect.status)) {
		assert.ok(
			res.ok,
			`${c.name}: expected success (${c.expect.status}) but got error ${JSON.stringify(
				res.ok ? undefined : res.error
			)}`
		);
		assert.strictEqual(res.status, c.expect.status, `${c.name}: status`);
		const parsed = parse(action.spec.output, res.result);
		assert.ok(
			parsed.ok,
			`${c.name}: result does not match spec.output: ${JSON.stringify(
				parsed.ok ? undefined : parsed.issues
			)}`
		);
		if (c.expect.fields) assert_fields(res.result, c.expect.fields, c.name);
		return { status: res.status, body: res.result };
	}

	assert.ok(!res.ok, `${c.name}: expected error status ${c.expect.status} but got success`);
	assert.strictEqual(
		res.status,
		c.expect.status,
		`${c.name}: error status (error ${JSON.stringify(res.error)})`
	);
	// the code, not just the status it answers: several codes share a status
	assert.strictEqual(
		res.error.code,
		c.expect.error_code ?? http_status_to_jsonrpc_error_code(c.expect.status),
		`${c.name}: error.code (error ${JSON.stringify(res.error)})`
	);
	if (c.expect.error_reason === null) {
		const { data } = res.error;
		assert.ok(
			!(data !== null && typeof data === 'object' && Object.hasOwn(data, 'reason')),
			`${c.name}: error.data.reason expected absent, got ${JSON.stringify(data)}`
		);
	} else if (c.expect.error_reason !== undefined) {
		// present AND equal: a backend that dropped the reason must not pass a row
		// declaring one — the reason is the distinguishing bit of a mask
		const reason = (res.error.data as { reason?: unknown } | undefined)?.reason;
		assert.strictEqual(reason, c.expect.error_reason, `${c.name}: error.data.reason`);
	}
	if (c.expect.fields) assert_fields(res.error.data, c.expect.fields, c.name);
	return { status: res.status, body: res.error };
};

const assert_rest_case = (
	c: ConformanceCase,
	route: RouteSpec,
	sent: ConformanceCaseResponse
): NormalizedResponse => {
	const { status, body } = sent;
	assert.strictEqual(status, c.expect.status, `${c.name}: status (body ${JSON.stringify(body)})`);
	if (is_success_status(c.expect.status)) {
		const parsed = parse(route.output, body);
		assert.ok(
			parsed.ok,
			`${c.name}: body does not match route output: ${JSON.stringify(
				parsed.ok ? undefined : parsed.issues
			)}`
		);
	} else if (c.expect.error_reason !== undefined) {
		const error = (body as { error?: unknown } | undefined)?.error;
		assert.strictEqual(error, c.expect.error_reason, `${c.name}: body.error`);
	}
	if (c.expect.fields) assert_fields(body, c.expect.fields, c.name);
	return { status, body };
};

/**
 * Refuse the rows a table can't honestly run, before any is sent
 * (`describe_conformance_table_tests` runs it at collection):
 *
 * - a REST row pinning `error_reason: null`, since a REST error body always
 *   names its code in `error`
 * - a REST row setting `error_code`, which only a JSON-RPC envelope carries
 * - a row whose status is not 2xx expecting the session cookie minted
 *   (`set_cookie` `'set'` or `'clear_then_set'`), which could never pass
 *   `assert_session_cookie`
 *
 * @throws Error naming the first such case
 */
export const check_conformance_cases = (cases: ReadonlyArray<ConformanceCase>): void => {
	for (const c of cases) {
		const rest = c.request.method.startsWith('/');
		if (rest && c.expect.error_reason === null) {
			throw new Error(
				`conformance: case '${c.name}' pins error_reason null on a REST route, whose error ` +
					`body always names its code in \`error\` — pin the code instead.`
			);
		}
		if (rest && c.expect.error_code !== undefined) {
			throw new Error(
				`conformance: case '${c.name}' sets error_code on a REST route, whose error body ` +
					`carries no JSON-RPC code — pin error_reason instead.`
			);
		}
		const set_cookie = c.expect.set_cookie ?? 'none';
		if (
			!is_success_status(c.expect.status) &&
			(set_cookie === 'set' || set_cookie === 'clear_then_set')
		) {
			throw new Error(
				`conformance: case '${c.name}' expects a ${c.expect.status} that mints the session ` +
					`cookie (set_cookie '${set_cookie}') — no refusal may mint one.`
			);
		}
	}
};

/**
 * Register a `describe` block with a test for each case, or an `xfail_until` for
 * one marked `xfail`, then one for each equivalence group.
 *
 * @throws Error at collection on a case `check_conformance_cases` refuses
 */
export const describe_conformance_table_tests = (options: ConformanceTableOptions): void => {
	const resolved_rpc_endpoints = resolve_conformance_rpc_endpoints(options);
	// Filled as the case tests run, and read by the group tests registered after
	// them: vitest runs a describe's tests in registration order.
	const equivalence_groups = new Map<
		string,
		Array<{ name: string; normalized: NormalizedResponse }>
	>();
	const cases = options.ws ? options.cases.filter(is_ws_conformance_case) : options.cases;
	check_conformance_cases(options.cases);
	const group_sizes = new Map<string, number>();
	for (const c of cases) {
		const group = c.expect.equivalence_group;
		if (group) group_sizes.set(group, (group_sizes.get(group) ?? 0) + 1);
	}
	// a group the WS filter left a single member of has nothing to compare;
	// on HTTP every group runs, so an undersized one still fails loud
	const group_names = new Set(
		[...group_sizes].filter(([, size]) => !options.ws || size >= 2).map(([group]) => group)
	);
	describe(options.suite_name ?? 'conformance table', () => {
		for (const c of cases) {
			const label = c.note ? `${c.name} — ${c.note}` : c.name;
			const group = c.expect.equivalence_group;
			const recorded = group !== undefined && group_names.has(group);
			const body = async (): Promise<void> => {
				const normalized = await run_case(c, options, resolved_rpc_endpoints);
				if (recorded && group) {
					const members = equivalence_groups.get(group) ?? [];
					members.push({ name: c.name, normalized });
					equivalence_groups.set(group, members);
				}
			};
			if (c.xfail) {
				xfail_until(c.xfail, label, body);
			} else {
				test(label, body);
			}
		}
		// Every member that recorded must have answered the same status and a
		// deep-equal body, so a prober can't tell the masked paths apart by them. One
		// whose case failed, an `xfail` included, recorded nothing. Each impl is held to
		// it alone.
		for (const group of group_names) {
			test(`equivalence group '${group}' — members are wire-indistinguishable`, () => {
				const members = equivalence_groups.get(group) ?? [];
				assert.ok(
					members.length >= 2,
					`equivalence group '${group}': expected >= 2 members to have recorded, got ` +
						`${members.length} — a group pins indistinguishability between paths, so it ` +
						`needs at least a pair (check the member cases ran and weren't all xfail).`
				);
				const [first, ...rest] = members;
				// narrows `first` for the typechecker (noUncheckedIndexedAccess)
				assert.ok(first);
				for (const member of rest) {
					assert.deepStrictEqual(
						member.normalized,
						first.normalized,
						`equivalence group '${group}': '${member.name}' is distinguishable from ` +
							`'${first.name}' — a prober could tell these masked paths apart. The ` +
							`normalized {status, body} must be byte-identical across all members.`
					);
				}
			});
		}
	});
};
