import './assert_dev_env.ts';

/**
 * The malformed-envelope and invalid-params cases for a JSON-RPC endpoint, as
 * data.
 *
 * Hono-free, so the in-process `describe_rpc_attack_surface_tests` and the
 * cross-process `describe_rpc_adversarial_cross_tests` run one set.
 *
 * @module
 */

import { assert } from 'vitest';
import type { AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import type { AppSurfaceRpcEndpoint, AppSurfaceRpcMethod } from '../http/surface.ts';
import { is_public_auth } from '../http/auth_shape.ts';
import { is_void_schema } from '../http/schema_helpers.ts';
import { JSONRPC_ERROR_CODES } from '../http/jsonrpc_errors.ts';
import type { JsonrpcErrorCode, JsonrpcRequestId } from '../http/jsonrpc.ts';
import { ERROR_AUTHENTICATION_REQUIRED, ERROR_INVALID_JSON_BODY } from '../http/error_schemas.ts';
import { PROTOCOL_ACTION_METHODS } from '../actions/action_codegen.ts';
import { TESTING_METHOD_PREFIX } from './surface_invariants.ts';
import { assert_jsonrpc_error_response, create_rpc_request_text } from './rpc_helpers.ts';
import { assert_skip_entries_known } from './integration_helpers.ts';
import {
	generate_input_test_cases,
	generate_undeclared_key_cases,
	type InputTestCase,
	type InputTestCaseOptions
} from './adversarial_input_cases.ts';

const PROTOCOL_METHODS: ReadonlySet<string> = new Set(PROTOCOL_ACTION_METHODS);

const RPC_ENVELOPE_PROBE_ID = 'envelope_probe';

/** One malformed-envelope request and the refusal it owes. */
export interface RpcEnvelopeCase {
	readonly name: string;
	/**
	 * Who sends it: the principal `method`'s auth admits, so that auth isn't what
	 * refuses it, or a caller with no credential, for the cases that pin an order
	 * against auth.
	 */
	readonly as: 'authorized' | 'anonymous';
	/** The declared method whose auth picks the principal (`'authorized'`). */
	readonly method: AppSurfaceRpcMethod;
	/** A raw POST body, or a GET query string starting with `?`. */
	readonly request:
		| { readonly verb: 'POST'; readonly body: string }
		| { readonly verb: 'GET'; readonly query: string };
	readonly expect: {
		readonly status: number;
		readonly code: JsonrpcErrorCode;
		/** The response's `id`: the request's, or `null` for a refusal that doesn't echo it. */
		readonly id: JsonrpcRequestId | null;
		/** `error.data.reason` exactly, or `null` to require it absent or `null`. */
		readonly reason: string | null;
	};
}

export interface RpcEnvelopeCaseOptions {
	/**
	 * Method names never chosen as a case's method. An entry naming no method
	 * on the endpoint throws.
	 */
	readonly skip_methods?: ReadonlyArray<string>;
}

/**
 * The JSON values that are neither an object nor `null`, one per JSON type.
 * No input schema admits one from a `GET` `?params=`, and a POST envelope
 * refuses each, as it does `null`.
 */
const RPC_NON_OBJECT_PARAMS: ReadonlyArray<string> = ['42', '[1]', '"x"', 'true'];

const BACKSLASH = String.fromCharCode(92);

/**
 * The token cap on one JSON message, both spines' `MAX_JSON_TOKENS`. An
 * independent copy, so a spine that raises its cap well past it fails the case
 * built from it. One that lowers its cap still passes.
 */
const MAX_JSON_TOKENS_ON_THE_WIRE = 16_384;

/**
 * The `SERDE_REFUSED_PARAMS_JSON` entries too long for a `GET` query string:
 * a server's header limit (Node's 16 KiB) refuses the request before the
 * dispatcher reads it, so the `GET` cases leave them out.
 */
const RPC_GET_PARAMS_CASE_MAX_LENGTH = 4096;

/**
 * JSON object texts that both spines refuse as invalid JSON and `JSON.parse`
 * accepts, each with a label. The last is refused for its token count, before any
 * parse (`count_json_tokens`), and the others by the parse (`parse_json_text`).
 */
export const SERDE_REFUSED_PARAMS_JSON: ReadonlyArray<readonly [label: string, json: string]> = [
	['a lone surrogate escape', `{"x":"${BACKSLASH}ud800"}`],
	['a lone surrogate escape in a key', `{"${BACKSLASH}udc00":1}`],
	['a number out of f64 range', '{"x":1e400}'],
	['nesting 128 deep', `{"x":${'['.repeat(127)}${']'.repeat(127)}}`],
	// `JSON.parse` keeps the last key, so only reading the text sees the first
	['a lone surrogate escape under a duplicated key', `{"x":"${BACKSLASH}ud800","x":1}`],
	// the object, the key and the array beside the elements: three past the cap
	[
		'more tokens than the token cap',
		`{"x":[${Array(MAX_JSON_TOKENS_ON_THE_WIRE).fill('0').join(',')}]}`
	]
];

/** The `data.reason` the dispatchers answer a `GET` of a `side_effects` method with. */
export const rpc_get_side_effects_reason = (method: string): string =>
	`method '${method}' has side effects and must use POST`;

/**
 * Build the malformed-envelope cases for one RPC endpoint — the dispatcher's
 * envelope parse, method lookup, and GET read restriction.
 *
 * Most cases use the endpoint's first read (`side_effects: false`), and are left out
 * when it has none. The rest:
 *
 * - Every read gets a `GET` with each non-object `params` value (`42`, `[1]`, `"x"`,
 *   `true`), refused `invalid_params`. The query string is no envelope, so the
 *   dispatcher's params validation is what refuses it.
 * - The first mutation that isn't public gets a `GET`, refused `invalid_request`.
 *
 * Three cases pin an order against auth, sent with no credential:
 *
 * - That `GET` of a mutation is still `invalid_request`, since the read restriction runs
 *   before authorization.
 * - A batch array naming that mutation is `invalid_request` with `id: null`. The envelope
 *   parse runs first, and batches are unsupported.
 * - A `GET` with non-object params, of the first read that requires an identity, is the
 *   401. Params validation runs after authorization.
 *
 * `_testing_*` methods, protocol methods and `skip_methods` get no case.
 *
 * @throws Error on a `skip_methods` entry naming no method on the endpoint
 */
export const create_rpc_envelope_cases = (
	endpoint: AppSurfaceRpcEndpoint,
	options: RpcEnvelopeCaseOptions = {}
): Array<RpcEnvelopeCase> => {
	assert_skip_entries_known(
		'create_rpc_envelope_cases',
		'skip_methods',
		options.skip_methods,
		new Set(endpoint.methods.map((m) => m.name)),
		`a method on the endpoint at '${endpoint.path}'`
	);
	const skip = new Set(options.skip_methods);
	const eligible = endpoint.methods.filter(
		(m) =>
			!m.name.startsWith(TESTING_METHOD_PREFIX) &&
			!PROTOCOL_METHODS.has(m.name) &&
			!skip.has(m.name)
	);
	const read = eligible.find((m) => !m.side_effects);
	const mutation = eligible.find((m) => m.side_effects && !is_public_auth(m.auth));
	const id = RPC_ENVELOPE_PROBE_ID;
	const cases: Array<RpcEnvelopeCase> = [];

	if (read) {
		const post = (name: string, body: string, expect: RpcEnvelopeCase['expect']): void => {
			cases.push({ name, as: 'authorized', method: read, request: { verb: 'POST', body }, expect });
		};
		const get = (name: string, query: string, expect: RpcEnvelopeCase['expect']): void => {
			cases.push({ name, as: 'authorized', method: read, request: { verb: 'GET', query }, expect });
		};
		const invalid_request = { status: 400, code: JSONRPC_ERROR_CODES.invalid_request };
		const m = read.name;
		const q = encodeURIComponent;

		post('non-JSON body → parse_error', 'not-json', {
			status: 400,
			code: JSONRPC_ERROR_CODES.parse_error,
			id: null,
			reason: null
		});
		// what `serde_json` refuses and `JSON.parse` accepts: refused as invalid
		// JSON on both spines (`parse_json_text`), in `params` and in the GET query
		for (const [label, params_json] of SERDE_REFUSED_PARAMS_JSON) {
			post(
				`${label} in the body → parse_error`,
				`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":${JSON.stringify(m)},"params":${params_json}}`,
				{ status: 400, code: JSONRPC_ERROR_CODES.parse_error, id: null, reason: null }
			);
			if (params_json.length <= RPC_GET_PARAMS_CASE_MAX_LENGTH) {
				get(
					`GET ${label} in params → invalid_params`,
					`?method=${q(m)}&id=${id}&params=${q(params_json)}`,
					{ status: 400, code: JSONRPC_ERROR_CODES.invalid_params, id, reason: null }
				);
			}
		}
		post(
			'wrong jsonrpc version → invalid_request',
			JSON.stringify({ jsonrpc: '1.0', id, method: m }),
			{ ...invalid_request, id, reason: null }
		);
		post('missing jsonrpc field → invalid_request', JSON.stringify({ id, method: m }), {
			...invalid_request,
			id,
			reason: null
		});
		post('missing method field → invalid_request', JSON.stringify({ jsonrpc: '2.0', id }), {
			...invalid_request,
			id,
			reason: null
		});
		post('missing id field → invalid_request', JSON.stringify({ jsonrpc: '2.0', method: m }), {
			...invalid_request,
			id: null,
			reason: null
		});
		// HTTP issues no server-initiated requests, so a reply is refused like a
		// notification, its id unechoed
		post(
			'response-shaped body → invalid_request',
			JSON.stringify({ jsonrpc: '2.0', id, result: {} }),
			{ ...invalid_request, id: null, reason: null }
		);
		post(
			'batch (array) body → invalid_request',
			JSON.stringify([{ jsonrpc: '2.0', id, method: m }]),
			{ ...invalid_request, id: null, reason: null }
		);
		post(
			'unknown method name → method_not_found',
			JSON.stringify({ jsonrpc: '2.0', id, method: '__nonexistent_method__' }),
			{ status: 404, code: JSONRPC_ERROR_CODES.method_not_found, id, reason: null }
		);
		get('GET missing method → invalid_request', `?id=${id}`, {
			...invalid_request,
			id: null,
			reason: 'missing method query parameter'
		});
		get('GET missing id → invalid_request', `?method=${q(m)}`, {
			...invalid_request,
			id: null,
			reason: 'missing id query parameter'
		});
		// an empty value is a missing one, not a method or an id of ''
		get('GET empty method → invalid_request', `?method=&id=${id}`, {
			...invalid_request,
			id: null,
			reason: 'missing method query parameter'
		});
		get('GET empty id → invalid_request', `?method=${q(m)}&id=`, {
			...invalid_request,
			id: null,
			reason: 'missing id query parameter'
		});
		get('GET unknown method name → method_not_found', `?method=__nonexistent_method__&id=${id}`, {
			status: 404,
			code: JSONRPC_ERROR_CODES.method_not_found,
			id,
			reason: null
		});
		// the whole query is decoded before any key is read, so the refusal
		// echoes no id — a key the endpoint never reads included
		get('GET undecodable query → invalid_request', `?method=${q(m)}&id=${id}&junk=%FF`, {
			...invalid_request,
			id: null,
			reason: 'undecodable query string'
		});
		get('GET invalid JSON params → invalid_params', `?method=${q(m)}&id=${id}&params=not-json`, {
			status: 400,
			code: JSONRPC_ERROR_CODES.invalid_params,
			id,
			reason: null
		});
		// a present non-object `params`, `null` included, fails the envelope schema
		// on POST
		for (const value of [...RPC_NON_OBJECT_PARAMS, 'null']) {
			post(
				`POST non-object params (${value}) → invalid_request`,
				create_rpc_request_text(m, value, id),
				{ ...invalid_request, id, reason: null }
			);
		}
	}

	// on every read, since a spine that decodes params per handler can drift on any
	// of them
	for (const r of eligible) {
		if (r.side_effects) continue;
		for (const value of RPC_NON_OBJECT_PARAMS) {
			cases.push({
				name: `GET non-object params (${value}) → invalid_params: ${r.name}`,
				as: 'authorized',
				method: r,
				request: {
					verb: 'GET',
					query: `?method=${encodeURIComponent(r.name)}&id=${id}&params=${encodeURIComponent(value)}`
				},
				expect: { status: 400, code: JSONRPC_ERROR_CODES.invalid_params, id, reason: null }
			});
		}
	}

	// The read must require an identity — an identity-optional one admits the
	// anonymous caller, whose params validation then refuses
	const protected_read = eligible.find(
		(r) => !r.side_effects && (r.auth.account === 'required' || r.auth.actor === 'required')
	);
	if (protected_read) {
		cases.push({
			name: 'ordering: anonymous GET non-object params → 401, not invalid_params',
			as: 'anonymous',
			method: protected_read,
			request: {
				verb: 'GET',
				query: `?method=${encodeURIComponent(protected_read.name)}&id=${id}&params=42`
			},
			expect: {
				status: 401,
				code: JSONRPC_ERROR_CODES.unauthenticated,
				id,
				reason: ERROR_AUTHENTICATION_REQUIRED
			}
		});
	}

	if (mutation) {
		const query = `?method=${encodeURIComponent(mutation.name)}&id=${id}`;
		const expect = {
			status: 400,
			code: JSONRPC_ERROR_CODES.invalid_request,
			id,
			reason: rpc_get_side_effects_reason(mutation.name)
		};
		cases.push({
			name: 'GET mutation method → invalid_request (side effects)',
			as: 'authorized',
			method: mutation,
			request: { verb: 'GET', query },
			expect
		});
		cases.push({
			name: 'ordering: anonymous GET mutation method → invalid_request, not 401',
			as: 'anonymous',
			method: mutation,
			request: { verb: 'GET', query },
			expect
		});
		cases.push({
			name: 'ordering: anonymous batch (array) body → invalid_request, not 401',
			as: 'anonymous',
			method: mutation,
			request: {
				verb: 'POST',
				body: JSON.stringify([{ jsonrpc: '2.0', id, method: mutation.name }])
			},
			expect: { status: 400, code: JSONRPC_ERROR_CODES.invalid_request, id: null, reason: null }
		});
	}

	return cases;
};

/**
 * Build the URL and `RequestInit` that send an envelope case. The URL is `endpoint_path`,
 * with the case's query string for a `GET`.
 *
 * @param headers - headers to add, such as the credential's
 */
export const to_rpc_envelope_request = (
	endpoint_path: string,
	c: RpcEnvelopeCase,
	headers: Record<string, string> = {}
): { url: string; init: RequestInit } =>
	c.request.verb === 'POST'
		? {
				url: endpoint_path,
				init: {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', ...headers },
					body: c.request.body
				}
			}
		: { url: `${endpoint_path}${c.request.query}`, init: { method: 'GET', headers } };

/**
 * Assert a response is the refusal an envelope case owes: its status, and a well-formed
 * JSON-RPC error envelope with its code, echoed `id`, and `data.reason`.
 *
 * @param body - the parsed response body
 */
export const assert_rpc_envelope_refusal = (
	status: number,
	body: unknown,
	c: RpcEnvelopeCase
): void => {
	const detail = `${c.name}: got ${status} ${JSON.stringify(body)}`;
	assert.strictEqual(status, c.expect.status, detail);
	assert_jsonrpc_error_response(body, c.expect.code);
	const envelope = body as { id: unknown; error: { data?: unknown } };
	assert.strictEqual(envelope.id, c.expect.id, `${detail} — echoed id`);
	const data = envelope.error.data;
	const reason =
		typeof data === 'object' && data !== null ? (data as { reason?: unknown }).reason : undefined;
	assert.strictEqual(reason ?? null, c.expect.reason, `${detail} — data.reason`);
};

/**
 * Generate the schema-invalid params cases for one RPC method's input.
 *
 * `generate_input_test_cases` minus its structural cases: a non-object body
 * is a non-object `params`, which the JSON-RPC envelope refuses
 * (`invalid_request`) before params validation runs, and the envelope cases
 * cover it. A void input, which the generator has no body for, gets the
 * whole-body key cases: it takes no `params` or an empty object, and refuses
 * any key. Every case returned owes 400 `invalid_params`.
 *
 * @throws Error if the base `params`, seeded (`InputTestCaseOptions.base`) or
 *   generated, fails the input schema. A void input ignores the seed.
 */
export const generate_rpc_params_test_cases = (
	input: AnySchema,
	options?: InputTestCaseOptions
): Array<InputTestCase> =>
	(is_void_schema(input)
		? generate_undeclared_key_cases(input, {})
		: generate_input_test_cases(input, options)
	).filter((tc) => tc.expected_error !== ERROR_INVALID_JSON_BODY);
