import './assert_dev_env.ts';

/**
 * JSON-RPC test helpers: building requests, asserting responses, and calling a method in
 * one step (`rpc_call`).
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
 * What a suite's `rpc_endpoints` option takes: the endpoint specs, or a factory of them.
 * Pass a factory when the handlers close over the app's deps, as in
 * `create_standard_rpc_actions(ctx.deps, …)`, since each test app has its own.
 *
 * A suite may also call a factory at setup with stub contexts, so its paths and methods
 * must not depend on `ctx` (`resolve_rpc_endpoints_for_setup`).
 */
export type RpcEndpointsSuiteOption =
	Array<RpcEndpointSpec> | ((ctx: AppServerContext) => Array<RpcEndpointSpec>);

/**
 * Resolve a suite's `rpc_endpoints` option to an array, to read its paths and specs
 * before an app exists. A factory is called twice, each time with a fresh stub context,
 * and the first result is returned. Its handlers close over stubs, so don't call them.
 *
 * A factory's paths and methods must not depend on `ctx`. One that does can resolve to
 * endpoints here that the running app doesn't serve, and the comparison of the two calls
 * doesn't catch it.
 *
 * @throws Error if the two calls differ in endpoint paths or method names, whatever
 *   their order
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
 * `live_rpc_endpoints`, in order, each method once. The first spec wins, so a
 * declared spec wins over its live twin.
 *
 * @param rpc_endpoints - the declared surface
 * @param session_cookie_name - the cookie name a factory is resolved with
 * @param live_rpc_endpoints - the methods mounted beside the declared surface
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
 * A `params` of `undefined` or `null` is left out of the envelope, since JSON-RPC forbids
 * `"params": null`. To send one anyway, build the body with `create_rpc_request_text`.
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
 * @param params_json - the params as raw JSON text, or `undefined` to omit them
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
 * Build the URL of a JSON-RPC `GET`, with `method`, `id` and the JSON of `params` in the
 * query. A `params` of `undefined` or `null` is left out.
 *
 * The endpoint reads an `id` that spells an integer as a number, so the string `'42'` is
 * echoed as 42.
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

/** Assert that a response body is a `JsonrpcErrorResponse`, with `expected_code` when given. */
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
 * Assert that a response body is a `JsonrpcResponse`, a success, whose `result` parses
 * against `output_schema` when given.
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

/** Sends a request and resolves to its response. `http_transport` makes one from a Hono app. */
export type RpcTestTransport = (url: string, init: RequestInit) => Promise<Response>;

/** Make an `RpcTestTransport` that sends to a Hono app in-process. */
export const http_transport =
	(app: {
		request: (input: string, init: RequestInit) => Promise<Response> | Response;
	}): RpcTestTransport =>
	async (url, init) =>
		app.request(url, init);

/**
 * Copy a `Headers` into a record with lowercased keys. A header with several values gets
 * them joined by commas, except `Set-Cookie`, which keeps its last alone: read those with
 * `getSetCookie`.
 */
export const headers_to_record = (headers: Headers): Record<string, string> => {
	const record: Record<string, string> = {};
	headers.forEach((value, key) => {
		record[key] = value;
	});
	return record;
};

/**
 * What `rpc_call` returns: the JSON-RPC result or error, with the HTTP status and the
 * response headers (`headers_to_record`).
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
 * Where `rpc_call` sends: a Hono app, such as `TestApp.app`, or a transport, such as
 * `TestFixture.transport`.
 */
export type RpcCallApp =
	| { request: (input: string, init: RequestInit) => Promise<Response> | Response }
	| RpcTestTransport;

/** Arguments for `rpc_call`. */
export interface RpcCallArgs {
	app: RpcCallApp;
	/** RPC endpoint path, e.g. `'/api/rpc'`. */
	path: string;
	method: string;
	/** The method's params. `undefined` and `null` both send none. */
	params?: unknown;
	/**
	 * Params as raw JSON text, sent verbatim in place of `params` — for a
	 * spelling `JSON.stringify` loses (`5.0`, `-0`). Passing both throws.
	 */
	params_json?: string;
	/**
	 * Request headers, such as the credential's. They replace the defaults of the same
	 * name in any case: `host`, `origin` (`TEST_ORIGIN`) and `content-type`.
	 */
	headers?: Record<string, string>;
	/** @default 'test' */
	id?: string | number;
	/**
	 * The HTTP method. The endpoint serves `'GET'` for `side_effects: false` methods alone.
	 *
	 * @default 'POST'
	 */
	verb?: 'POST' | 'GET';
	/**
	 * Leave out the default `origin` header. Set it to send a bearer or daemon token, which
	 * the server discards beside an `Origin` or `Referer`, or call `rpc_call_non_browser`,
	 * which sets it for you.
	 */
	suppress_default_origin?: boolean;
}

/** The default headers of every `rpc_call` request. */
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

/** The default headers of a request without `suppress_default_origin`. */
const RPC_CALL_DEFAULT_HEADERS: Readonly<Record<string, string>> = {
	...RPC_CALL_DEFAULT_HEADERS_BASE,
	origin: TEST_ORIGIN
};

/**
 * The response `rpc_call_raw` returns: the HTTP status, the headers
 * (`headers_to_record`), every `Set-Cookie` line in order, and the parsed JSON
 * body, the whole envelope with `jsonrpc` and `id`.
 */
export interface RpcCallRawResult {
	status: number;
	headers: Record<string, string>;
	set_cookies: ReadonlyArray<string>;
	body: unknown;
}

/**
 * Send one JSON-RPC request as `rpc_call` does, and return the whole body, its envelope
 * unchecked. `rpc_call` drops anything outside `result` and `error`.
 *
 * @throws Error if both `params` and `params_json` are given
 * @throws SyntaxError if the response body is not JSON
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
 * @param method - the method called, for the error message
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
 * Call a JSON-RPC method and return its result or error. A JSON-RPC error comes back as
 * `{ok: false, error}`, whatever the HTTP status.
 *
 * @throws Error if the response body isn't JSON, or is neither a `JsonrpcResponse` nor a
 *   `JsonrpcErrorResponse`, as the origin check's 403 `forbidden_origin` is not
 * @throws Error if both `params` and `params_json` are given
 */
export const rpc_call = async (args: RpcCallArgs): Promise<RpcCallResult> =>
	parse_rpc_call_result(await rpc_call_raw(args), args.method);

/**
 * `rpc_call` without the default `origin` header, for sending a bearer or daemon token,
 * which the server discards beside one (`RpcCallArgs.suppress_default_origin`).
 */
export const rpc_call_non_browser = (
	args: Omit<RpcCallArgs, 'suppress_default_origin'>
): Promise<RpcCallResult> => rpc_call({ ...args, suppress_default_origin: true });

/** An `RpcCallResult` whose success `result` has the type of the spec's output. */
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

/** Arguments for `rpc_call_for_spec`: those of `rpc_call`, with `spec` in place of `method`. */
export type RpcCallForSpecArgs<TSpec extends RequestResponseActionSpec> = Omit<
	RpcCallArgs,
	'method' | 'params'
> & {
	spec: TSpec;
	params: Infer<TSpec['input']>;
};

/**
 * Call an action as `rpc_call` does, with `params` and the success `result` typed by its
 * spec, and the `result` parsed against `spec.output`. A JSON-RPC error comes back as
 * `{ok: false, error}`. To send malformed params, use `rpc_call`.
 *
 * @throws Error if a success `result` fails `spec.output`, or where `rpc_call` throws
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
 * Call a method as `rpc_call` does and return its `result`, parsed by `output_schema`. To
 * assert on an error response, use `rpc_call`.
 *
 * @throws Error if the response is a JSON-RPC error, if the result fails `output_schema`,
 *   or where `rpc_call` throws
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
 * Find a method's `RpcAction` and its endpoint's path, the first where several endpoints
 * have the method, or `undefined` where none does.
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
 * Find a method's entry in a generated surface (`AppSurface.rpc_endpoints`) and its
 * endpoint's path, the first where several endpoints have the method, or `undefined`
 * where none does.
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
 * The path of the one RPC endpoint in `rpc_endpoints`.
 *
 * @throws Error if `rpc_endpoints` is empty or has more than one entry
 */
export const require_rpc_endpoint_path = (
	rpc_endpoints: ReadonlyArray<RpcEndpointSpec>
): string => {
	if (rpc_endpoints.length === 0) {
		throw new Error(
			'rpc_endpoints is empty — the suite requires an RPC endpoint. Declare one on its `surface_source`, or pass `rpc_endpoints` to a suite that takes it.'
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
