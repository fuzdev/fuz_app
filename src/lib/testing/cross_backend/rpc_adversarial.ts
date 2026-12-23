import '../assert_dev_env.ts';

/**
 * Cross-process malformed-envelope and invalid-params suite for a JSON-RPC
 * endpoint: the cases `describe_rpc_attack_surface_tests` runs in-process
 * against stub apps, sent to a real backend. A backend with its own envelope or
 * params parsing can drift on either, and the action-manifest parity gate
 * compares no field schemas.
 *
 * - **Envelopes**: the cases of `create_rpc_envelope_cases`, each pinning the
 *   status, the JSON-RPC code, the echoed `id`, and `data.reason`. The methods
 *   `live_rpc_endpoints` adds get cases of their own.
 * - **Params**: the cases of `generate_rpc_params_test_cases` for each method,
 *   each owing 400 `invalid_params` with the `data.reason` the broken field
 *   declares (`expected_invalid_reason`). One test per method reports every case
 *   that answers otherwise.
 * - **Protocol methods over HTTP**: `heartbeat` and `cancel`, served on a socket
 *   alone, answer `method_not_found`. One listed at `rpc_path`, declared or
 *   live-mounted, is left out. `peer/ping`, on a backend with
 *   `capabilities.peer_request`, is refused for having no socket to answer over.
 *
 * The first two groups leave out the protocol actions (`PROTOCOL_ACTION_METHODS`).
 * A `_testing_*` method gets params cases only, and only from the live mount.
 *
 * Those two groups send each case as a principal its method's auth admits, so
 * that auth isn't what refuses it. The exception is the envelope cases that pin
 * an order against auth, sent with no credential. This asks two things of the
 * keeper:
 *
 * - It holds one of the roles each role-gated method accepts.
 *   `default_cross_process_setup` seeds `keeper` and `admin`, and
 *   `extra_keeper_roles` adds others.
 * - It has a single actor. With a second one, a method that requires an actor
 *   answers `actor_required` before it validates params, so list those methods in
 *   `skip_methods`.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import type { RpcAction } from '../../actions/action_types.ts';
import {
	generate_app_surface,
	type AppSurfaceRpcEndpoint,
	type AppSurfaceSpec,
	type RpcEndpointSpec
} from '../../http/surface.ts';
import { is_public_auth, type RouteAuth } from '../../http/auth_shape.ts';
import { JSONRPC_VERSION } from '../../http/jsonrpc.ts';
import { JSONRPC_ERROR_CODES } from '../../http/jsonrpc_errors.ts';
import { cancel_action_spec } from '../../actions/cancel.ts';
import { heartbeat_action_spec } from '../../actions/heartbeat.ts';
import {
	BUILTIN_CREDENTIAL_TYPES,
	CREDENTIAL_TYPE_API_TOKEN,
	CREDENTIAL_TYPE_DAEMON_TOKEN,
	CREDENTIAL_TYPE_SESSION
} from '../../auth/credential_type_schema.ts';
import { PROTOCOL_ACTION_METHODS } from '../../actions/action_codegen.ts';
import { TESTING_METHOD_PREFIX } from '../surface_invariants.ts';
import { assert_jsonrpc_error_response, create_rpc_post_init } from '../rpc_helpers.ts';
import { assert_skip_entries_known } from '../integration_helpers.ts';
import {
	assert_rpc_envelope_refusal,
	create_rpc_envelope_cases,
	generate_rpc_params_test_cases,
	to_rpc_envelope_request,
	type RpcEnvelopeCase
} from '../rpc_envelope_cases.ts';
import type { ConformancePrincipal } from './conformance_case.ts';
import { resolve_conformance_principal } from './conformance_principal.ts';
import { requires, test_if } from './capabilities.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions, TestFixture } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';
import { xfail_until, type XfailMarker } from './xfail.ts';
import { expected_invalid_reason, type InputTestCase } from '../adversarial_input_cases.ts';

// The wire bytes, not the producer's constants (`actions/peer_ping.ts`), so a
// renamed value fails here.
const PEER_PING_METHOD = 'peer/ping';
const REASON_PEER_NO_TRANSPORT = 'peer_no_transport';

export interface RpcAdversarialCrossTestOptions extends RpcPathCapabilityGatedCrossSuiteOptions {
	/** The declared surface; the endpoint at `rpc_path` supplies the methods and their input schemas. */
	readonly surface_source: AppSurfaceSpec;
	/**
	 * The endpoints the backend live-mounts, resolved
	 * (`resolve_rpc_endpoints_for_setup` turns the factory form into this). The
	 * whole live mount is fine: what the one at `rpc_path` carries beyond the
	 * declared surface runs too, such as cell verbs and `_testing_*` backdoors.
	 * Omitted, only declared methods run.
	 */
	readonly live_rpc_endpoints?: ReadonlyArray<RpcEndpointSpec>;
	/**
	 * Methods to leave out of the envelope and params groups, beyond the protocol
	 * actions always left out. An entry naming no method at `rpc_path`, declared
	 * or live-mounted, throws.
	 */
	readonly skip_methods?: ReadonlyArray<string>;
	/**
	 * Valid params per method (method name → params) to build its params cases
	 * from, in place of the generated base, for an input whose valid shape the
	 * generator can't reach. Each must pass the method's input schema; one that
	 * doesn't throws at collection, naming the method. The cases are sent as a
	 * single-actor principal, so an override omits `acting`.
	 *
	 * An entry is ignored, with no error, when it names no method that runs here
	 * or one whose input is void.
	 */
	readonly input_overrides?: ReadonlyMap<string, Record<string, unknown>>;
	/**
	 * Generated params cases a backend is known to answer otherwise, each run
	 * as its own `xfail_until` test; the method's other cases keep their test.
	 * Pass it only for the backend that diverges.
	 */
	readonly xfail_params?: ReadonlyArray<RpcParamsXfail>;
}

/** Generated params cases of one method marked `xfail_until`, by case label. */
export interface RpcParamsXfail extends XfailMarker {
	readonly method: string;
	/**
	 * `InputTestCase.label`s of `generate_rpc_params_test_cases(method's input)`.
	 * A label that matches no case run here fails the suite.
	 */
	readonly labels: ReadonlyArray<string>;
}

const PROTOCOL_METHODS: ReadonlySet<string> = new Set(PROTOCOL_ACTION_METHODS);

/** The keeper principal on each builtin credential channel. */
const CHANNEL_PRINCIPALS: Readonly<Record<string, ConformancePrincipal>> = {
	[CREDENTIAL_TYPE_SESSION]: 'keeper',
	[CREDENTIAL_TYPE_DAEMON_TOKEN]: 'daemon',
	[CREDENTIAL_TYPE_API_TOKEN]: 'token'
};

/**
 * The principal a method's auth admits: `anonymous` for a public method, the
 * keeper's session where the method takes one, else the first builtin channel its
 * credential gate names.
 *
 * The in-process twin is `select_auth_app`, which throws on a non-session channel
 * paired with a role other than keeper. This one doesn't, since the keeper holds
 * every builtin role on each channel.
 *
 * @throws Error when no builtin channel admits the method's credential types
 */
const to_authorized_principal = (auth: RouteAuth): ConformancePrincipal => {
	if (is_public_auth(auth)) return 'anonymous';
	const credential_types = auth.credential_types;
	if (!credential_types?.length || credential_types.includes(CREDENTIAL_TYPE_SESSION)) {
		return 'keeper';
	}
	const channel = BUILTIN_CREDENTIAL_TYPES.find((t) => credential_types.includes(t));
	const principal = channel === undefined ? undefined : CHANNEL_PRINCIPALS[channel];
	if (!principal) {
		throw new Error(
			`rpc_adversarial: no builtin channel admits credential types '${credential_types.join(
				"', '"
			)}'`
		);
	}
	return principal;
};

const to_case_principal = (c: RpcEnvelopeCase): ConformancePrincipal =>
	c.as === 'anonymous' ? 'anonymous' : to_authorized_principal(c.method.auth);

const send_as = async (
	fixture: TestFixture,
	principal: ConformancePrincipal,
	url: string,
	init: RequestInit
): Promise<{ status: number; body: unknown }> => {
	const { transport, headers } = await resolve_conformance_principal(fixture, principal);
	const res = await transport(url, {
		...init,
		headers: { ...(init.headers as Record<string, string> | undefined), ...headers }
	});
	const text = await res.text();
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = text;
	}
	return { status: res.status, body };
};

const reason_of = (body: unknown): unknown => {
	const data = (body as { error?: { data?: unknown } } | null)?.error?.data;
	return typeof data === 'object' && data !== null
		? (data as { reason?: unknown }).reason
		: undefined;
};

/**
 * The live-mounted actions at `rpc_path` the declared endpoint lacks, each
 * method once, in mount order, with their surface form. `null` when there are
 * none.
 */
const to_off_surface = (
	rpc_path: string,
	declared: ReadonlySet<string>,
	live_rpc_endpoints: ReadonlyArray<RpcEndpointSpec> | undefined
): { actions: Array<RpcAction>; endpoint: AppSurfaceRpcEndpoint } | null => {
	const seen = new Set(declared);
	const actions: Array<RpcAction> = [];
	for (const live of live_rpc_endpoints ?? []) {
		if (live.path !== rpc_path) continue;
		for (const action of live.actions) {
			if (seen.has(action.spec.method)) continue;
			seen.add(action.spec.method);
			actions.push(action);
		}
	}
	if (actions.length === 0) return null;
	const surface = generate_app_surface({
		route_specs: [],
		middleware_specs: [],
		rpc_endpoints: [{ path: rpc_path, actions }]
	});
	const endpoint = surface.rpc_endpoints[0];
	if (!endpoint) throw new Error(`rpc_adversarial: no surface for the live mount at '${rpc_path}'`);
	return { actions, endpoint };
};

export const describe_rpc_adversarial_cross_tests = (
	options: RpcAdversarialCrossTestOptions
): void => {
	const { setup_test, surface_source } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const skip = new Set(options.skip_methods);

	const endpoint = surface_source.surface.rpc_endpoints.find((e) => e.path === rpc_path);
	const endpoint_spec = surface_source.rpc_endpoints.find((e) => e.path === rpc_path);
	const off_surface = endpoint
		? to_off_surface(
				rpc_path,
				// a `_testing_*` method listed on the declared surface is skipped there,
				// so it must stay eligible here, where the live mount walks it
				new Set(
					endpoint.methods
						.map((m) => m.name)
						.filter((name) => !name.startsWith(TESTING_METHOD_PREFIX))
				),
				options.live_rpc_endpoints
			)
		: null;
	// one check over both endpoints, each then handed the entries it carries
	const skip_on = (e: AppSurfaceRpcEndpoint): Array<string> | undefined => {
		const names = new Set(e.methods.map((m) => m.name));
		return options.skip_methods?.filter((method) => names.has(method));
	};
	if (endpoint) {
		assert_skip_entries_known(
			'describe_rpc_adversarial_cross_tests',
			'skip_methods',
			options.skip_methods,
			new Set(
				[endpoint, off_surface?.endpoint].flatMap((e) => e?.methods.map((m) => m.name) ?? [])
			),
			`a method at '${rpc_path}', declared or live-mounted`
		);
	}

	describe('RPC adversarial envelopes (cross-process)', () => {
		if (!endpoint || !endpoint_spec) {
			test('the RPC endpoint is on the declared surface', () => {
				assert.fail(`no RPC endpoint at '${rpc_path}' on the declared surface`);
			});
			return;
		}
		const cases = create_rpc_envelope_cases(endpoint, { skip_methods: skip_on(endpoint) });
		test('the envelope cases cover the endpoint', () => {
			// both halves need a read and a mutation to choose; a surface
			// lacking either loses cases silently otherwise
			assert.ok(
				cases.some((c) => !c.method.side_effects),
				'no read method to carry the POST and GET envelope cases'
			);
			assert.ok(
				cases.some((c) => c.method.side_effects),
				'no authenticated mutation to carry the GET read-restriction cases'
			);
		});
		for (const c of cases) {
			test(c.name, async () => {
				const fixture = await setup_test();
				const { url, init } = to_rpc_envelope_request(rpc_path, c);
				const { status, body } = await send_as(fixture, to_case_principal(c), url, init);
				assert_rpc_envelope_refusal(status, body, c);
			});
		}
	});

	const off_surface_cases = off_surface
		? create_rpc_envelope_cases(off_surface.endpoint, {
				skip_methods: skip_on(off_surface.endpoint)
			})
		: [];
	// a live mount can add no method an envelope case uses, such as only
	// `_testing_*` ones, and vitest fails a describe holding no test
	if (off_surface_cases.length > 0) {
		describe('RPC adversarial envelopes, live-mounted methods off the declared surface (cross-process)', () => {
			for (const c of off_surface_cases) {
				test(c.name, async () => {
					const fixture = await setup_test();
					const { url, init } = to_rpc_envelope_request(rpc_path, c);
					const { status, body } = await send_as(fixture, to_case_principal(c), url, init);
					assert_rpc_envelope_refusal(status, body, c);
				});
			}
		});
	}

	describe('RPC adversarial params (cross-process)', () => {
		if (!endpoint || !endpoint_spec) return;
		let total = 0;
		const xfails = new Map<string, RpcParamsXfail>();
		for (const x of options.xfail_params ?? []) {
			for (const label of x.labels) xfails.set(`${x.method}\0${label}`, x);
		}
		const matched_xfails = new Set<string>();

		/** Send one case; a refusal message when it is not the canonical 400. */
		const check_case = async (
			fixture: TestFixture,
			action: RpcAction,
			tc: InputTestCase
		): Promise<string | null> => {
			const { status, body } = await send_as(
				fixture,
				to_authorized_principal(action.spec.auth),
				rpc_path,
				create_rpc_post_init(action.spec.method, tc.body)
			);
			const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
			const expected_reason = expected_invalid_reason(action.spec.input, tc);
			if (
				status === 400 &&
				code === JSONRPC_ERROR_CODES.invalid_params &&
				reason_of(body) === expected_reason
			) {
				return null;
			}
			const owed = expected_reason === undefined ? 'no reason' : `reason '${expected_reason}'`;
			return `[${tc.label}] params ${JSON.stringify(tc.body)} → ${status} ${JSON.stringify(
				body
			)} (owed 400 invalid_params, ${owed})`;
		};

		// the declared methods, then the live-mounted ones the declared surface lacks
		const declared_actions = endpoint_spec.actions.filter(
			(action) =>
				!action.spec.method.startsWith(TESTING_METHOD_PREFIX) &&
				endpoint.methods.some((m) => m.name === action.spec.method)
		);
		for (const action of [...declared_actions, ...(off_surface?.actions ?? [])]) {
			const { method, input } = action.spec;
			if (PROTOCOL_METHODS.has(method)) continue;
			if (skip.has(method)) continue;
			const all_cases = generate_rpc_params_test_cases(input, {
				base: options.input_overrides?.get(method),
				label: method
			});
			if (all_cases.length === 0) continue;
			total += all_cases.length;
			const param_cases: Array<InputTestCase> = [];
			for (const tc of all_cases) {
				const key = `${method}\0${tc.label}`;
				const xfail = xfails.get(key);
				if (!xfail) {
					param_cases.push(tc);
					continue;
				}
				matched_xfails.add(key);
				xfail_until(xfail, `${method}: [${tc.label}] → 400 invalid_params`, async () => {
					const failure = await check_case(await setup_test(), action, tc);
					// the failure text itself, so `fails_with` can read the answer;
					// an assertion would print it truncated
					if (failure !== null) assert.fail(failure);
				});
			}
			if (param_cases.length === 0) continue;

			test(`${method}: every generated invalid params case → 400 invalid_params`, async () => {
				const fixture = await setup_test();
				const failures: Array<string> = [];
				for (const tc of param_cases) {
					const failure = await check_case(fixture, action, tc);
					if (failure) failures.push(failure);
				}
				assert.deepStrictEqual(
					failures,
					[],
					`${method}: ${failures.length} of ${param_cases.length} cases not refused invalid_params`
				);
			});
		}
		test('every xfail_params entry names a generated case', () => {
			// a stale entry would otherwise xfail nothing, silently
			const unmatched = [...xfails.keys()]
				.filter((key) => !matched_xfails.has(key))
				.map((key) => key.replace('\0', ': '));
			assert.deepStrictEqual(unmatched, []);
		});
		test('generated params cases exist', () => {
			assert.ok(total > 0, 'no params cases generated — schema walking may be broken');
		});
	});

	describe('RPC protocol methods over HTTP (cross-process)', () => {
		const mounted = new Set(
			[endpoint, off_surface?.endpoint].flatMap((e) => e?.methods.map((m) => m.name) ?? [])
		);
		for (const { method } of [heartbeat_action_spec, cancel_action_spec]) {
			if (mounted.has(method)) continue;
			test(`${method} → 404 method_not_found, with and without a credential`, async () => {
				const fixture = await setup_test();
				for (const principal of ['anonymous', 'keeper'] as const) {
					const { status, body } = await send_as(
						fixture,
						principal,
						rpc_path,
						create_rpc_post_init(method, {}, 1)
					);
					assert.strictEqual(status, 404, `${principal}: ${JSON.stringify(body)}`);
					assert.deepStrictEqual(
						body,
						{
							jsonrpc: JSONRPC_VERSION,
							id: 1,
							error: {
								code: JSONRPC_ERROR_CODES.method_not_found,
								message: `method not found: ${method}`
							}
						},
						principal
					);
				}
			});
		}

		const peer_request = requires(options.capabilities, ['peer_request']);
		test_if(peer_request, 'peer/ping → 400 invalid_request, no return transport', async () => {
			const fixture = await setup_test();
			for (const principal of ['anonymous', 'keeper'] as const) {
				const { status, body } = await send_as(
					fixture,
					principal,
					rpc_path,
					create_rpc_post_init(PEER_PING_METHOD, { nonce: 1 }, 1)
				);
				assert.strictEqual(status, 400, `${principal}: ${JSON.stringify(body)}`);
				assert.deepStrictEqual(
					body,
					{
						jsonrpc: JSONRPC_VERSION,
						id: 1,
						error: {
							code: JSONRPC_ERROR_CODES.invalid_request,
							message: 'peer/ping has no return transport',
							data: { reason: REASON_PEER_NO_TRANSPORT }
						}
					},
					principal
				);
			}
		});
		test_if(peer_request, 'peer/ping with an undeclared acting → 400 invalid_params', async () => {
			const fixture = await setup_test();
			const { status, body } = await send_as(
				fixture,
				'keeper',
				rpc_path,
				create_rpc_post_init(PEER_PING_METHOD, { nonce: 1, acting: fixture.actor.id }, 1)
			);
			assert.strictEqual(status, 400, JSON.stringify(body));
			assert_jsonrpc_error_response(body, JSONRPC_ERROR_CODES.invalid_params);
		});
	});
};
