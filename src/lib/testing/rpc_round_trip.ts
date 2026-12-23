import './assert_dev_env.ts';

/**
 * Round-trip tests over a backend's RPC methods: each is called with generated
 * params, and what it answers must be well-formed JSON-RPC, a success matching
 * the method's output schema.
 *
 * The tests share one fixture, with an authed account, an admin account and the
 * keeper. A side-effecting method called as the authed account runs on a fresh
 * account of its own, so a self-delete can't take the shared credential with it
 * (`round_trip_uses_fresh_account`). The success fixtures change rows, so their
 * test is registered last.
 *
 * @module
 */

import { describe, beforeAll, assert } from 'vitest';

import { check_db_invariants_and_close_after_all } from './db_invariants.ts';
import { is, parse } from '@fuzdev/fuz_schema/schema.ts';

import { ROLE_ADMIN } from '../auth/role_schema.ts';
import {
	JSONRPC_INTERNAL_ERROR,
	JSONRPC_METHOD_NOT_FOUND,
	JsonrpcErrorResponse
} from '../http/jsonrpc.ts';
import { jsonrpc_error_code_to_http_status } from '../http/jsonrpc_errors.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '../http/error_schemas.ts';
import type { TestAccount } from './test_app.ts';
import { generate_valid_body } from './schema_generators.ts';
import type {
	AppSurfaceSpec,
	AppSurfaceRpcEndpoint,
	AppSurfaceRpcMethod,
	RpcEndpointSpec
} from '../http/surface.ts';
import type { RpcAction } from '../actions/action_types.ts';
import {
	create_rpc_post_init,
	create_rpc_get_url,
	assert_jsonrpc_error_response,
	assert_jsonrpc_success_response,
	resolve_rpc_endpoints_for_setup,
	find_rpc_action,
	find_rpc_method,
	type RpcEndpointsSuiteOption
} from './rpc_helpers.ts';
import {
	assert_skip_entries_known,
	test_or_skip,
	is_credential_type_refusal,
	is_unauthenticated_refusal,
	pick_auth_principal,
	round_trip_uses_fresh_account,
	to_principal_headers,
	to_principal_transport,
	type AuthPrincipal,
	type KeeperHeaderProvider
} from './integration_helpers.ts';
import type { SetupTest, TestFixture } from './cross_backend/setup.ts';

export interface RpcRoundTripTestOptions {
	/** Builds the fixture every test shares, called once, in `beforeAll`. */
	setup_test: SetupTest;
	/**
	 * The declared surface. A method on `rpc_endpoints` that it doesn't list, by
	 * endpoint path and name, is not called over POST or GET, and nothing reports it.
	 */
	surface_source: AppSurfaceSpec;
	/** The session cookie's name, read only to resolve an `rpc_endpoints` factory at setup. */
	session_cookie_name: string;
	/**
	 * The RPC endpoints whose methods are called, for their specs: the handlers that
	 * answer are the backend's own. A factory is called twice at setup, with stub
	 * contexts, and must give the same paths and methods both times
	 * (`resolve_rpc_endpoints_for_setup`).
	 */
	rpc_endpoints: RpcEndpointsSuiteOption;
	/**
	 * Methods the POST and GET tests skip, by name (`'zap_plan'`). An entry naming no
	 * method on `rpc_endpoints` throws at collection. A skipped method's
	 * `success_fixtures` entry still runs.
	 */
	skip_methods?: Array<string>;
	/**
	 * Params to send in place of the generated ones, by method name. A key that names
	 * no method is ignored.
	 */
	input_overrides?: Map<string, Record<string, unknown>>;
	/**
	 * Factories that make a method succeed, by method name, for a method whose
	 * generated ids name no row: the generic tests accept the refusal it answers, so
	 * its output may never be checked. Each builds the row it needs and returns the
	 * params to POST. The response must then be a success that matches the method's
	 * `output`.
	 *
	 * The factories run in turn on the shared fixture, so each seeds rows of its own.
	 * A name that `rpc_endpoints` or the surface lacks fails the test.
	 * `create_spine_rpc_success_fixtures` (`testing/cross_backend/rpc_success_fixtures.ts`)
	 * builds the map for the standard spine methods.
	 */
	success_fixtures?: RpcSuccessFixtures;
}

/** One success-fixture request. */
export interface RpcSuccessFixtureCase {
	params: Record<string, unknown>;
	/**
	 * Auth headers to send in place of those `pick_rpc_auth` picks for the method,
	 * for a row that only its owner may act on.
	 *
	 * They must carry a session `Cookie`. Cross-process the request goes out with an
	 * `Origin`, and the server discards a bearer or daemon token sent with one.
	 */
	headers?: Record<string, string>;
}

/** Builds the rows a method needs to succeed, then returns the request. The fixture is the one the whole suite shares. */
export type RpcSuccessFixture = (fixture: TestFixture) => Promise<RpcSuccessFixtureCase>;

/** Success fixtures by method name (`RpcRoundTripTestOptions.success_fixtures`). */
export type RpcSuccessFixtures = Map<string, RpcSuccessFixture>;

/** A picked principal and the headers that carry its credential. */
export interface RpcRoundTripAuth {
	principal: AuthPrincipal;
	headers: Record<string, string>;
}

/**
 * The principal an RPC method is called as (`pick_auth_principal`), and the headers
 * that carry its credential. Send them through `to_principal_transport`.
 *
 * @param keeper - a `TestApp` or a `TestFixture`
 */
export const pick_rpc_auth = (
	method: AppSurfaceRpcMethod,
	keeper: KeeperHeaderProvider,
	authed_account: TestAccount,
	admin_account: TestAccount
): RpcRoundTripAuth => {
	const principal = pick_auth_principal(method.auth);
	return {
		principal,
		headers: to_principal_headers(principal, keeper, authed_account, admin_account)
	};
};

/**
 * Fail when a response refuses the credential of a non-public call, which would
 * otherwise pass as a well-formed error with the method never reached:
 *
 * - a 401 whose reason is `authentication_required`, or that names none
 *   (`is_unauthenticated_refusal`). The likely cause is an earlier call that
 *   destroyed the credential. A 401 with a reason of its own, such as
 *   `invalid_credentials`, is the handler's answer and passes.
 * - a 403 `credential_type_required`. Either the credential was dropped or
 *   replaced on the way, or the method admits `'api_token'` alone, which no
 *   principal sends. Skip such a method.
 *
 * A `'public'` call always passes.
 *
 * @param body - the parsed response body, or its text when it isn't JSON
 */
export const assert_rpc_authenticated = (
	method: string,
	status: number,
	body: unknown,
	principal: AuthPrincipal
): void => {
	if (principal === 'public') return;
	const parsed = parse(JsonrpcErrorResponse, body);
	const data = parsed.ok ? parsed.value.error.data : undefined;
	const reason =
		data !== null && typeof data === 'object' ? (data as { reason?: unknown }).reason : undefined;
	if (is_credential_type_refusal(status, reason)) {
		assert.fail(
			`method '${method}' answered 403 ${ERROR_CREDENTIAL_TYPE_REQUIRED} to the ${principal}` +
				` principal (data ${JSON.stringify(data)}) — the principal was picked because the` +
				` method's auth admits its credential type, so the credential never arrived as sent`
		);
	}
	if (!is_unauthenticated_refusal(status, reason)) return;
	const detail = parsed.ok
		? `code ${parsed.value.error.code}, message ${JSON.stringify(parsed.value.error.message)}${
				data === undefined ? '' : `, data ${JSON.stringify(data)}`
			}`
		: `body ${typeof body === 'string' ? body.slice(0, 500) : JSON.stringify(body).slice(0, 500)}`;
	assert.fail(
		`method '${method}' answered 401 to the ${principal} principal's credential (${detail})` +
			' — the call carried a credential its auth admits, so the backend owed an' +
			' authenticated answer; a 401 here means that credential stopped working'
	);
};

/**
 * Fail on `method not found` (-32601). It is a well-formed JSON-RPC error, so the
 * checks after this one would pass a backend that lacks a method the local
 * surface has.
 */
const assert_method_implemented = (method: string, body: unknown): void => {
	if (is(JsonrpcErrorResponse, body) && body.error.code === JSONRPC_METHOD_NOT_FOUND) {
		assert.fail(
			`method '${method}' is registered on the local surface but the backend` +
				` returned method-not-found — backend is missing this method (parity gap)`
		);
	}
};

/**
 * Read a response body as JSON, or as its raw text when it doesn't parse, so a
 * crash page is reported with its method rather than as a JSON parse error.
 */
const read_rpc_body = async (res: Response): Promise<unknown> => {
	const text = await res.text();
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
};

/** The HTTP status an `internal_error` maps to, read off the shared status table. */
const INTERNAL_ERROR_HTTP_STATUS = jsonrpc_error_code_to_http_status(JSONRPC_INTERNAL_ERROR);

/**
 * Fail on a crash: HTTP 500, which an uncaught throw and an unmapped error code both
 * answer, an `internal_error` (-32603), or any status from 500 up with no JSON-RPC error
 * envelope.
 *
 * Another status from 500 up passes with an envelope, since a handler answers one such as
 * `service_unavailable` (503) on purpose, for a dependency the tests don't provide.
 *
 * @param body - the parsed response body, or its text when it isn't JSON
 * @param expected - what the call owed, for the failure message
 */
const assert_not_crash = (
	method: string,
	status: number,
	body: unknown,
	expected: 'refusal' | 'success'
): void => {
	const parsed = parse(JsonrpcErrorResponse, body);
	const code = parsed.ok ? parsed.value.error.code : null;
	const crashed = parsed.ok
		? status === INTERNAL_ERROR_HTTP_STATUS || code === JSONRPC_INTERNAL_ERROR
		: status >= 500;
	if (!crashed) return;
	const message = parsed.ok
		? parsed.value.error.message
		: typeof body === 'string'
			? body.slice(0, 500)
			: JSON.stringify(body).slice(0, 500);
	assert.fail(
		`method '${method}' crashed on ${
			expected === 'success' ? 'its success fixture' : 'schema-valid params'
		} (status ${status}, code ${code ?? 'none'}, message ${JSON.stringify(message)})` +
			(expected === 'success'
				? ' — the fixture built a real row, so the backend owed a success here'
				: ' — the backend owes a declared refusal here (a 4xx, or a declared 5xx code)')
	);
};

/**
 * Assert a non-ok response is an acceptable refusal: the method exists, the
 * failure is not a crash (`assert_not_crash`), an authenticated call was not
 * refused as unauthenticated (`assert_rpc_authenticated`), and the body is a
 * well-formed JSON-RPC error envelope.
 */
const assert_rpc_refusal = (
	method: string,
	status: number,
	body: unknown,
	principal: AuthPrincipal
): void => {
	assert_method_implemented(method, body);
	assert_not_crash(method, status, body, 'refusal');
	assert_rpc_authenticated(method, status, body, principal);
	assert_jsonrpc_error_response(body);
};

interface DrivableRpcMethod {
	path: string;
	action: RpcAction;
	surface_method: AppSurfaceRpcMethod;
}

/**
 * The methods the POST and GET tests call, in endpoint order: each on a setup
 * endpoint, listed by the surface under the same path, and not in `skip_set`.
 */
const collect_drivable_rpc_methods = (
	rpc_endpoints: ReadonlyArray<RpcEndpointSpec>,
	surface_rpc_endpoints: ReadonlyArray<AppSurfaceRpcEndpoint>,
	skip_set: ReadonlySet<string>
): Array<DrivableRpcMethod> => {
	const drivable: Array<DrivableRpcMethod> = [];
	for (const ep of rpc_endpoints) {
		const surface_ep = surface_rpc_endpoints.find((e) => e.path === ep.path);
		if (!surface_ep) continue;
		for (const action of ep.actions) {
			if (skip_set.has(action.spec.method)) continue;
			const surface_method = surface_ep.methods.find((m) => m.name === action.spec.method);
			if (surface_method) drivable.push({ path: ep.path, action, surface_method });
		}
	}
	return drivable;
};

/**
 * Register round-trip tests for the methods of `rpc_endpoints` that the surface
 * lists too. Each is called over POST with generated params, and over GET as well
 * when it has `side_effects: false`.
 *
 * A success must match the method's `output`. A well-formed JSON-RPC error passes,
 * since generated ids name no row, except:
 *
 * - `method not found` (-32601): the backend lacks the method
 * - a crash: HTTP 500, `internal_error` (-32603), or any status from 500 up with
 *   no JSON-RPC envelope. Another declared code, such as `service_unavailable`
 *   (503), passes.
 * - a refusal of the credential sent (`assert_rpc_authenticated`)
 *
 * The 403 of a method whose role the keeper lacks passes too, with its handler never
 * reached.
 *
 * A method that can't be called this way goes in `skip_methods`. One whose params can't
 * be generated, or whose generated params can't reach its handler, takes an
 * `input_overrides` entry.
 *
 * Each test stops at its first failure, and calls no method after it.
 *
 * @throws Error at collection when a `skip_methods` entry names no method on
 *   `rpc_endpoints`, or when an `rpc_endpoints` factory's two calls disagree
 */
export const describe_rpc_round_trip_tests = (options: RpcRoundTripTestOptions): void => {
	const skip_set = new Set(options.skip_methods);
	// for the specs alone: a factory's `method`, `input` and `output` don't depend
	// on its ctx, so they match what the running backend serves
	const rpc_endpoints_for_setup = resolve_rpc_endpoints_for_setup(
		options.rpc_endpoints,
		options.session_cookie_name
	);
	const surface_rpc_endpoints = options.surface_source.surface.rpc_endpoints;
	assert_skip_entries_known(
		'describe_rpc_round_trip_tests',
		'skip_methods',
		skip_set,
		new Set(rpc_endpoints_for_setup.flatMap((ep) => ep.actions.map((a) => a.spec.method))),
		'a method on the RPC endpoints'
	);

	// one list, built at collection, so a test with no method reports a skip
	const drivable = collect_drivable_rpc_methods(
		rpc_endpoints_for_setup,
		surface_rpc_endpoints,
		skip_set
	);
	const drivable_reads = drivable.filter((d) => !d.action.spec.side_effects);

	describe('RPC round-trip validation', () => {
		let fixture: TestFixture;
		// `fixture` is unassigned until `beforeAll` runs, which the check allows for
		check_db_invariants_and_close_after_all(() => fixture);
		let authed_account: TestAccount;
		let admin_account: TestAccount;

		beforeAll(async () => {
			fixture = await options.setup_test();
			authed_account = await fixture.create_account({
				username: 'rpc_round_trip_authed',
				roles: []
			});
			admin_account = await fixture.create_account({
				username: 'rpc_round_trip_admin',
				roles: [ROLE_ADMIN]
			});
		});

		test_or_skip(
			'all RPC methods produce valid JSON-RPC responses (POST)',
			drivable.length === 0 ? 'no RPC method to drive' : null,
			async () => {
				for (const { path, action, surface_method } of drivable) {
					const override = options.input_overrides?.get(action.spec.method);
					const params = override ?? generate_valid_body(action.spec.input) ?? null;

					const picked = pick_rpc_auth(surface_method, fixture, authed_account, admin_account);
					const { principal, headers } = round_trip_uses_fresh_account(
						picked.principal,
						action.spec.side_effects
					)
						? pick_rpc_auth(
								surface_method,
								fixture,
								await fixture.create_account({ roles: [] }),
								admin_account
							)
						: picked;

					const init = create_rpc_post_init(action.spec.method, params);
					Object.assign(init.headers as Record<string, string>, headers);

					const res = await to_principal_transport(principal, fixture)(path, init);
					const body = await read_rpc_body(res);

					try {
						if (res.ok) {
							assert_jsonrpc_success_response(body, action.spec.output);
						} else {
							assert_rpc_refusal(action.spec.method, res.status, body, principal);
						}
					} catch (e) {
						throw new Error(
							`RPC round-trip POST failed for ${action.spec.method} (status ${res.status}): ${
								(e as Error).message
							}`
						);
					}
				}
			}
		);

		test_or_skip(
			'all read RPC methods produce valid JSON-RPC responses (GET)',
			drivable_reads.length === 0 ? 'no `side_effects: false` RPC method to drive' : null,
			async () => {
				for (const { path, action, surface_method } of drivable_reads) {
					const override = options.input_overrides?.get(action.spec.method);
					const params = override ?? generate_valid_body(action.spec.input) ?? undefined;

					const { principal, headers } = pick_rpc_auth(
						surface_method,
						fixture,
						authed_account,
						admin_account
					);

					const url = create_rpc_get_url(path, action.spec.method, params);
					const res = await to_principal_transport(principal, fixture)(url, { headers });
					const body = await read_rpc_body(res);

					try {
						if (res.ok) {
							assert_jsonrpc_success_response(body, action.spec.output);
						} else {
							assert_rpc_refusal(action.spec.method, res.status, body, principal);
						}
					} catch (e) {
						throw new Error(
							`RPC round-trip GET failed for ${action.spec.method} (status ${res.status}): ${
								(e as Error).message
							}`
						);
					}
				}
			}
		);

		const success_fixtures = options.success_fixtures;
		test_or_skip(
			'declared success fixtures produce schema-valid success bodies',
			success_fixtures?.size ? null : 'no success_fixtures declared',
			async () => {
				for (const [method, build] of success_fixtures ?? []) {
					const located = find_rpc_action(rpc_endpoints_for_setup, method);
					assert.ok(located, `success_fixtures references unknown RPC method '${method}'`);
					const surface = find_rpc_method(surface_rpc_endpoints, method);
					assert.ok(surface, `success_fixtures method '${method}' missing from generated surface`);

					const fixture_case = await build(fixture);
					const picked = pick_rpc_auth(surface.method_spec, fixture, authed_account, admin_account);
					const headers = fixture_case.headers ?? picked.headers;
					const init = create_rpc_post_init(method, fixture_case.params);
					Object.assign(init.headers as Record<string, string>, headers);

					// a fixture's own headers carry a session cookie, sent with no jar so
					// the keeper's can't stand in for one they lack
					const transport = fixture_case.headers
						? fixture.fresh_transport()
						: to_principal_transport(picked.principal, fixture);
					const res = await transport(located.path, init);
					const body = await read_rpc_body(res);
					try {
						assert_method_implemented(method, body);
						assert_not_crash(method, res.status, body, 'success');
						assert.ok(
							res.ok,
							`success fixture expected a success response, got status ${
								res.status
							}: ${JSON.stringify(body)}`
						);
						assert_jsonrpc_success_response(body, located.action.spec.output);
					} catch (e) {
						throw new Error(
							`RPC success-fixture failed for ${method} (status ${res.status}): ${
								(e as Error).message
							}`
						);
					}
				}
			}
		);
	});
};
