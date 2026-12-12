import './assert_dev_env.ts';

/**
 * JSON-RPC test helpers — request construction, response assertion, and
 * one-shot call ergonomics.
 *
 * Shared by `testing/rpc_attack_surface.ts`, `testing/rpc_round_trip.ts`, and
 * consumer-facing admin/audit suites that exercise RPC methods directly.
 *
 * @module
 */

import { assert } from 'vitest';
import { is, parse, type Schema, type Infer, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import {
	JSONRPC_VERSION,
	JsonrpcErrorResponse,
	JsonrpcResponse,
	type JsonrpcErrorCode
} from '../http/jsonrpc.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import type { RpcAction } from '../actions/action_types.ts';
import type {
	AppSurfaceRpcEndpoint,
	AppSurfaceRpcMethod,
	RpcEndpointSpec
} from '../http/surface.ts';
import type { AppServerContext } from '../server/app_server_context.ts';
import { create_stub_app_server_context } from './stubs.ts';
import { TEST_ORIGIN } from './test_origin.ts';

/**
 * Union accepted by the suite-level `rpc_endpoints` option — eager array or
 * a factory that takes an `AppServerContext` and returns endpoint specs. The
 * factory form is required when action handlers must close over the
 * per-test `ctx.deps` (e.g. the canonical
 * `create_standard_rpc_actions(ctx.deps, …)` pattern). `create_app_server`
 * resolves either shape natively; test helpers
 * forward the raw value to the top-level `rpc_endpoints` slot on
 * `CreateTestAppOptions` for live dispatch.
 */
export type RpcEndpointsSuiteOption =
	Array<RpcEndpointSpec> | ((ctx: AppServerContext) => Array<RpcEndpointSpec>);

/**
 * Resolve a suite's `rpc_endpoints` option to an array for setup-time
 * inspection (path lookup, action presence checks).
 *
 * For the factory form this invokes the factory twice with stub
 * `AppServerContext`s and asserts that both invocations produce the same
 * (path, method-list) shape — catching factories that close over mutable
 * state or otherwise diverge across calls. The first array is returned;
 * the second is discarded after the comparison. `create_app_server`
 * invokes the factory again per-test with its real ctx, and those are
 * the handlers that actually serve requests.
 *
 * Safe as long as the factory is pure with respect to the endpoint `path`
 * and the action `spec.method` list — the canonical helpers
 * (`create_standard_rpc_actions`, `create_admin_actions`, `create_account_actions`,
 * etc.) are. Factories that return a different `path` based on `ctx` will
 * produce a setup/runtime mismatch; the path-purity assert below surfaces
 * that as a clear `gro check` error rather than a silent test/runtime drift.
 *
 * @throws Error if the factory's two stub-ctx invocations produce different
 *   `(path, method-list)` shapes — surfaces non-pure factories at setup time.
 */
export const resolve_rpc_endpoints_for_setup = (
	rpc_endpoints: RpcEndpointsSuiteOption,
	session_cookie_name: string
): Array<RpcEndpointSpec> => {
	if (typeof rpc_endpoints !== 'function') return rpc_endpoints;
	const first = rpc_endpoints(create_stub_app_server_context(session_cookie_name));
	const second = rpc_endpoints(create_stub_app_server_context(session_cookie_name));
	const summarize = (eps: Array<RpcEndpointSpec>): string =>
		JSON.stringify(
			eps
				.map((ep) => ({
					path: ep.path,
					methods: ep.actions.map((a) => a.spec.method).sort()
				}))
				.sort((a, b) => a.path.localeCompare(b.path))
		);
	const summary_a = summarize(first);
	const summary_b = summarize(second);
	if (summary_a !== summary_b) {
		throw new Error(
			'rpc_endpoints factory is not path-pure: two invocations with equivalent stub ctxs produced different (path, method) shapes. ' +
				`The factory must be pure wrt endpoint path and action method list — see ../testing/rpc_helpers.ts. ` +
				`first=${summary_a} second=${summary_b}`
		);
	}
	return first;
};

/**
 * The request-response specs of a mounted RPC surface: `rpc_endpoints`, then
 * `live_rpc_endpoints`, each method once (the first spec wins, so a declared
 * spec wins over its live twin). What the suites that read a surface's specs
 * rather than a live backend's take — the id-access census and id seeding.
 *
 * @param rpc_endpoints - the declared surface, as the suites take it
 * @param session_cookie_name - the cookie name a factory is resolved with
 * @param live_rpc_endpoints - the methods mounted beside the declared surface
 * @returns each method's spec once, in mount order
 */
export const to_rpc_surface_specs = (
	rpc_endpoints: RpcEndpointsSuiteOption,
	session_cookie_name: string,
	live_rpc_endpoints?: RpcEndpointsSuiteOption
): Array<RequestResponseActionSpec> => {
	const endpoints = [
		...resolve_rpc_endpoints_for_setup(rpc_endpoints, session_cookie_name),
		...(live_rpc_endpoints
			? resolve_rpc_endpoints_for_setup(live_rpc_endpoints, session_cookie_name)
			: [])
	];
	const seen: Set<string> = new Set();
	return endpoints.flatMap((endpoint) =>
		endpoint.actions.flatMap(({ spec }) => {
			if (spec.kind !== 'request_response' || seen.has(spec.method)) return [];
			seen.add(spec.method);
			return [spec];
		})
	);
};

/**
 * Create a `RequestInit` for a JSON-RPC POST request.
 *
 * @param params - params (omit for parameterless methods; `null` is also
 *                stripped for ergonomic call sites — JSON-RPC 2.0 §4.2
 *                forbids `"params": null` on the wire, and `create_rpc_endpoint`
 *                rejects `literal(null)` action input schemas at registration).
 *                Tests that need to construct a literal `"params": null`
 *                envelope (e.g. asserting envelope-level rejection) should
 *                build the body inline rather than route through this helper.
 * @param id - request id (default `'test'`)
 */
export const create_rpc_post_init = (
	method: string,
	params?: unknown,
	id: string | number = 'test'
): RequestInit => {
	const envelope: Record<string, unknown> = { jsonrpc: JSONRPC_VERSION, method, id };
	if (params !== undefined && params !== null) envelope.params = params;
	return {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(envelope)
	};
};

/**
 * Build a JSON-RPC request envelope as text with `params_json` spliced in
 * verbatim as its `params`.
 *
 * For params `JSON.stringify` cannot spell: it writes `5.0` as `5` and `-0`
 * as `0`, so a value can't carry a float-spelled integer to the server. The
 * text is not checked; a malformed one reaches the server as sent.
 *
 * @param method - the JSON-RPC method
 * @param params_json - the params as raw JSON text, or `undefined` to omit them
 * @param id - request id (default `'test'`)
 * @returns the envelope's JSON text
 */
export const create_rpc_request_text = (
	method: string,
	params_json: string | undefined,
	id: string | number = 'test'
): string => {
	const head = JSON.stringify({ jsonrpc: JSONRPC_VERSION, method, id });
	return params_json === undefined ? head : `${head.slice(0, -1)},"params":${params_json}}`;
};

/**
 * Build a GET URL with JSON-RPC query parameters.
 *
 * @param endpoint_path - the RPC endpoint path (e.g., `/api/rpc`)
 * @param params - params (omit for parameterless methods)
 * @param id - request id (default `'test'`)
 */
export const create_rpc_get_url = (
	endpoint_path: string,
	method: string,
	params?: unknown,
	id: string | number = 'test'
): string => {
	const search = new URLSearchParams({ method, id: String(id) });
	if (params !== undefined && params !== null) {
		search.set('params', JSON.stringify(params));
	}
	return `${endpoint_path}?${search.toString()}`;
};

/**
 * Assert that a response body is a valid JSON-RPC error response.
 *
 * Validates the structure matches `JsonrpcErrorResponse` and optionally
 * checks the error code.
 *
 * @param expected_code - optional error code to assert
 */
export const assert_jsonrpc_error_response = (
	body: unknown,
	expected_code?: JsonrpcErrorCode
): void => {
	const result = parse(JsonrpcErrorResponse, body);
	assert.ok(result.ok, `not a valid JSON-RPC error response: ${JSON.stringify(body)}`);
	if (expected_code !== undefined) {
		assert.strictEqual(
			result.value.error.code,
			expected_code,
			`expected error code ${expected_code}, got ${result.value.error.code}`
		);
	}
};

/**
 * Assert that a response body is a valid JSON-RPC success response.
 *
 * Validates the structure matches `JsonrpcResponse`. When `output_schema`
 * is provided, also validates the `result` field against the declared
 * output schema — matching the REST round-trip's `assert_response_matches_spec`.
 *
 * @param output_schema - optional schema to validate the `result` field against
 */
export const assert_jsonrpc_success_response = (body: unknown, output_schema?: AnySchema): void => {
	const result = parse(JsonrpcResponse, body);
	assert.ok(result.ok, `not a valid JSON-RPC success response: ${JSON.stringify(body)}`);
	if (output_schema) {
		const output_result = parse(output_schema, result.value.result);
		if (!output_result.ok) {
			assert.fail(
				`JSON-RPC result does not match output schema: ${JSON.stringify(output_result.issues)}`
			);
		}
	}
};

// -- rpc_call: one-shot RPC over a Hono-ish app ------------------------------

/**
 * Minimal transport surface — the duck type `Hono.request` already satisfies.
 * Extracted so test setups that want an in-process / WS / mock path can plug
 * a different dispatcher without changing call sites.
 */
export type RpcTestTransport = (url: string, init: RequestInit) => Promise<Response>;

/** Adapt a `Hono`-style app into an `RpcTestTransport`. */
export const http_transport =
	(app: {
		request: (input: string, init: RequestInit) => Promise<Response> | Response;
	}): RpcTestTransport =>
	async (url, init) =>
		app.request(url, init);

/**
 * Snapshot a `Headers` object into a plain `Record` with lowercased keys
 * (`Headers` iteration normalizes the casing already). Multiple values for one
 * header collapse to the comma-joined form `Headers` exposes; `Set-Cookie` is
 * the lone platform exception these call sites never assert on. Lets a
 * response's headers travel back through `RpcCallResult` for header-level
 * assertions (no-fingerprint, `expect.headers`).
 */
export const headers_to_record = (headers: Headers): Record<string, string> => {
	const record: Record<string, string> = {};
	headers.forEach((value, key) => {
		record[key] = value;
	});
	return record;
};

/**
 * Discriminated return from `rpc_call`. `status` is the HTTP status; `headers`
 * is the response-headers snapshot (lowercased keys) so callers can assert
 * header-level properties (e.g. no backend-fingerprinting headers).
 */
export type RpcCallResult =
	| { ok: true; status: number; headers: Record<string, string>; result: unknown }
	| {
			ok: false;
			status: number;
			headers: Record<string, string>;
			error: { code: number; message: string; data?: unknown };
	  };

/**
 * App shape accepted by `rpc_call`. Either a Hono-like object with a
 * `.request(input, init)` method (in-process `TestApp.app` directly) or a
 * bare `RpcTestTransport` callable (cross-process `fixture.transport`).
 */
export type RpcCallApp =
	| { request: (input: string, init: RequestInit) => Promise<Response> | Response }
	| RpcTestTransport;

/** Arguments for `rpc_call`. */
export interface RpcCallArgs {
	/** Hono-like app or bare `RpcTestTransport` callable. */
	app: RpcCallApp;
	/** RPC endpoint path, e.g. `'/api/rpc'`. */
	path: string;
	/** JSON-RPC method name. */
	method: string;
	/**
	 * Params for the call. Omit (or pass `undefined`) for parameterless
	 * (`s.void`) methods — the helper drops `params` from the envelope
	 * either way. See `create_rpc_post_init` for the null-stripping
	 * affordance and JSON-RPC 2.0 §4.2's prohibition on `params: null`.
	 */
	params?: unknown;
	/**
	 * Params as raw JSON text, sent verbatim in place of `params` — for a
	 * spelling `JSON.stringify` loses (`5.0`, `-0`). Exclusive with `params`.
	 */
	params_json?: string;
	/** Extra request headers (session cookie, bearer, etc.). Overrides defaults. */
	headers?: Record<string, string>;
	/** Request id. Defaults to `'test'`. */
	id?: string | number;
	/** HTTP verb — `'POST'` (default) or `'GET'` for `side_effects: false` methods. */
	verb?: 'POST' | 'GET';
	/**
	 * Suppress the default `origin` header. Required for bearer-auth paths:
	 * `bearer_auth` discards the token when Origin or Referer is present
	 * (browser context), so probing it via `rpc_call` needs this flag — or
	 * use `rpc_call_non_browser`, which sets it for you.
	 */
	suppress_default_origin?: boolean;
}

/** Base default headers merged into every `rpc_call` request. */
const RPC_CALL_DEFAULT_HEADERS_BASE: Readonly<Record<string, string>> = {
	host: 'localhost',
	'Content-Type': 'application/json'
};

/**
 * Merge header records case-insensitively, later sources replacing earlier
 * ones — a plain spread would keep `Content-Type` and `content-type` as two
 * keys, which `fetch` joins into one comma-separated value. Names come out
 * lowercased; values pass through unvalidated, so a test can still send a
 * malformed header to the server.
 */
const merge_header_records = (
	...sources: Array<Readonly<Record<string, string>> | undefined>
): Record<string, string> => {
	const merged: Record<string, string> = {};
	for (const source of sources) {
		if (!source) continue;
		for (const [name, value] of Object.entries(source)) merged[name.toLowerCase()] = value;
	}
	return merged;
};

/** Default headers merged into every `rpc_call` request. Includes `origin`. */
const RPC_CALL_DEFAULT_HEADERS: Readonly<Record<string, string>> = {
	...RPC_CALL_DEFAULT_HEADERS_BASE,
	origin: TEST_ORIGIN
};

/**
 * The unparsed response `rpc_call_raw` returns: the HTTP status, the
 * response-headers snapshot (lowercased keys), every `Set-Cookie` line in
 * order (the snapshot keeps one), and the JSON body exactly as the server sent
 * it — the whole envelope, `jsonrpc` and `id` included.
 */
export interface RpcCallRawResult {
	status: number;
	headers: Record<string, string>;
	set_cookies: ReadonlyArray<string>;
	body: unknown;
}

/**
 * Send one JSON-RPC request the way `rpc_call` does — same defaults, verbs
 * and header merging — and return the response unparsed.
 *
 * For callers that compare whole bodies (the cross-backend differential),
 * where `rpc_call`'s envelope parse would hide anything outside `result` /
 * `error`.
 *
 * @throws Error if the response body is not JSON
 */
export const rpc_call_raw = async (args: RpcCallArgs): Promise<RpcCallRawResult> => {
	const {
		app,
		path,
		method,
		params,
		params_json,
		headers,
		id = 'test',
		verb = 'POST',
		suppress_default_origin
	} = args;
	if (params !== undefined && params_json !== undefined) {
		throw new Error(`rpc_call: pass params or params_json, not both (method=${method})`);
	}

	const defaults = suppress_default_origin
		? RPC_CALL_DEFAULT_HEADERS_BASE
		: RPC_CALL_DEFAULT_HEADERS;

	let url: string;
	let init: RequestInit;
	if (verb === 'GET') {
		url = create_rpc_get_url(path, method, params, id);
		if (params_json !== undefined) {
			url += `&${new URLSearchParams({ params: params_json }).toString()}`;
		}
		init = { method: 'GET', headers: merge_header_records(defaults, headers) };
	} else {
		url = path;
		const post = create_rpc_post_init(method, params, id);
		init = {
			method: 'POST',
			headers: merge_header_records(defaults, post.headers as Record<string, string>, headers),
			body: params_json === undefined ? post.body : create_rpc_request_text(method, params_json, id)
		};
	}

	const res = await (typeof app === 'function' ? app(url, init) : app.request(url, init));
	return {
		status: res.status,
		headers: headers_to_record(res.headers),
		set_cookies: res.headers.getSetCookie(),
		body: await res.json()
	};
};

/**
 * Parse a raw JSON-RPC response into `rpc_call`'s discriminated result.
 *
 * @param raw - the response `rpc_call_raw` returned
 * @param method - the method called, for the error message
 * @returns the success or error branch
 * @throws Error if the body is neither a valid `JsonrpcResponse` nor
 *   `JsonrpcErrorResponse` envelope
 */
export const parse_rpc_call_result = (raw: RpcCallRawResult, method: string): RpcCallResult => {
	const { status, headers, body } = raw;
	if (is(JsonrpcResponse, body)) {
		return { ok: true, status, headers, result: body.result };
	}
	if (is(JsonrpcErrorResponse, body)) {
		return {
			ok: false,
			status,
			headers,
			error: {
				code: body.error.code,
				message: body.error.message,
				data: body.error.data
			}
		};
	}
	throw new Error(
		`rpc_call: response is not a valid JSON-RPC envelope (method=${method}, status=${
			status
		}): ${JSON.stringify(body)}`
	);
};

/**
 * One-shot JSON-RPC call over a Hono app.
 *
 * Merges sensible defaults (`host`, `origin`, `Content-Type`) under
 * caller-provided headers, fires POST (default) or GET, parses the envelope,
 * and returns a discriminated result.
 *
 * @throws Error if the response body is neither a valid `JsonrpcResponse`
 *   nor `JsonrpcErrorResponse` envelope — protocol-level failures the caller
 *   should never tolerate. All JSON-RPC errors come back via `{ok: false, error}`
 *   so assertions can focus on `error.code` / `error.data.reason`.
 */
export const rpc_call = async (args: RpcCallArgs): Promise<RpcCallResult> =>
	parse_rpc_call_result(await rpc_call_raw(args), args.method);

/**
 * Same as `rpc_call` but without the default `origin` header. Use for
 * bearer-auth probes: `bearer_auth` discards the token when Origin or
 * Referer is present (browser context), so a bearer probe via `rpc_call`
 * would short-circuit to 401 before the token is ever validated.
 *
 * Equivalent to `rpc_call({...args, suppress_default_origin: true})`.
 */
export const rpc_call_non_browser = (
	args: Omit<RpcCallArgs, 'suppress_default_origin'>
): Promise<RpcCallResult> => rpc_call({ ...args, suppress_default_origin: true });

/**
 * Typed discriminated result returned by `rpc_call_for_spec`. The success
 * branch's `result` is inferred from `TSpec['output']`. The error branch
 * stays untyped because JSON-RPC `error.data` shapes vary per error and
 * are asserted per call site.
 */
export type RpcCallResultForSpec<TSpec extends RequestResponseActionSpec> =
	| {
			ok: true;
			status: number;
			headers: Record<string, string>;
			result: Infer<TSpec['output']>;
	  }
	| {
			ok: false;
			status: number;
			headers: Record<string, string>;
			error: { code: number; message: string; data?: unknown };
	  };

/** Arguments for `rpc_call_for_spec`. `spec` replaces the loose `method` field. */
export type RpcCallForSpecArgs<TSpec extends RequestResponseActionSpec> = Omit<
	RpcCallArgs,
	'method' | 'params'
> & {
	/** Action spec whose `method` drives the envelope and whose `input`/`output` types pin params + result. */
	spec: TSpec;
	/** Params, typed against `spec.input`. */
	params: Infer<TSpec['input']>;
};

/**
 * Typed wrapper over `rpc_call` — binds `params` and the success `result` to
 * the output types of `spec.input` and `spec.output` (`Infer`) via
 * the generic.
 *
 * Success results are validated at runtime against `spec.output` (same
 * contract as `rpc_call_typed`); a mismatch throws. Error responses come
 * back on the discriminated `{ok: false, error}` branch — use this for
 * happy-path + denial-path assertions where the error `data.reason` shape
 * is still asserted manually. For adversarial input tests that send
 * malformed params, use the untyped `rpc_call`.
 *
 * @throws Error if the success `result` does not parse against `spec.output`,
 *   or if `rpc_call` itself throws on an envelope violation.
 */
export const rpc_call_for_spec = async <TSpec extends RequestResponseActionSpec>(
	args: RpcCallForSpecArgs<TSpec>
): Promise<RpcCallResultForSpec<TSpec>> => {
	const { spec, params, ...rest } = args;
	const res = await rpc_call({ ...rest, method: spec.method, params });
	if (!res.ok) {
		return res;
	}
	const parsed = parse(spec.output, res.result);
	if (!parsed.ok) {
		throw new Error(
			`rpc_call_for_spec(${spec.method}) result did not match spec.output: ${JSON.stringify(
				parsed.issues
			)}`
		);
	}
	return {
		ok: true,
		status: res.status,
		headers: res.headers,
		result: parsed.value as Infer<TSpec['output']>
	};
};

/**
 * Same as `rpc_call` but parses the success `result` through the given
 * output schema and returns typed data. Envelope-level failures or error
 * responses throw — use the untyped `rpc_call` for tests that need to
 * assert on specific error shapes.
 *
 * @throws Error if the response is a JSON-RPC error, if `rpc_call` throws
 *   on an envelope violation, or if the result fails `output_schema` (parsed with
 *   `parse`).
 */
export const rpc_call_typed = async <T>(
	args: RpcCallArgs,
	output_schema: Schema<T, any>
): Promise<T> => {
	const res = await rpc_call(args);
	if (!res.ok) {
		throw new Error(
			`rpc_call_typed(${args.method}) returned error: code=${res.error.code} message=${
				res.error.message
			} data=${JSON.stringify(res.error.data)}`
		);
	}
	const parsed = parse(output_schema, res.result);
	if (!parsed.ok) {
		throw new Error(
			`rpc_call_typed(${args.method}) result did not match output schema: ${JSON.stringify(
				parsed.issues
			)}`
		);
	}
	return parsed.value;
};

// -- registry/surface lookup helpers -----------------------------------------

/**
 * Find the `RpcAction` for a method within a set of RPC endpoint specs.
 * Returns both the endpoint path and the matched action. `undefined` when
 * the method is not registered.
 */
export const find_rpc_action = (
	rpc_endpoints: ReadonlyArray<RpcEndpointSpec>,
	method: string
): { path: string; action: RpcAction } | undefined => {
	for (const ep of rpc_endpoints) {
		for (const action of ep.actions) {
			if (action.spec.method === method) return { path: ep.path, action };
		}
	}
	return undefined;
};

/**
 * Find the generated surface entry for a method — the shape returned by
 * `generate_app_surface` (JSON-serializable, useful for schema assertions
 * at the boundary of a consumer test).
 */
export const find_rpc_method = (
	rpc_endpoints: ReadonlyArray<AppSurfaceRpcEndpoint>,
	method: string
): { path: string; method_spec: AppSurfaceRpcMethod } | undefined => {
	for (const ep of rpc_endpoints) {
		for (const method_spec of ep.methods) {
			if (method_spec.name === method) return { path: ep.path, method_spec };
		}
	}
	return undefined;
};

/**
 * Resolve a single RPC endpoint path — the common case where a consumer
 * mounts exactly one `create_rpc_endpoint`.
 *
 * Used at suite setup time to hard-fail integration suites (admin / audit /
 * SSE / rate-limiting) when the consumer omitted `rpc_endpoints` rather
 * than letting tests fail mid-run with confusing errors.
 *
 * Callers that need multi-endpoint support should iterate `rpc_endpoints`
 * directly.
 *
 * @throws Error if `rpc_endpoints` is empty (hard-fail; see the suite options
 *   docs) or has more than one entry (ambiguous).
 */
export const require_rpc_endpoint_path = (
	rpc_endpoints: ReadonlyArray<RpcEndpointSpec>
): string => {
	if (rpc_endpoints.length === 0) {
		throw new Error(
			'rpc_endpoints is empty — the admin/audit integration suites require an RPC endpoint. Pass `rpc_endpoints` on the suite options.'
		);
	}
	if (rpc_endpoints.length > 1) {
		throw new Error(
			`rpc_endpoints has ${
				rpc_endpoints.length
			} entries; this helper expects exactly one. Iterate rpc_endpoints manually for multi-endpoint setups.`
		);
	}
	return rpc_endpoints[0]!.path;
};
