import './assert_dev_env.ts';

/**
 * Composable RPC attack surface test suite.
 *
 * Three test groups for JSON-RPC 2.0 endpoints:
 * 1. **Auth enforcement** — per-method auth inside the dispatcher
 * 2. **Adversarial envelopes** — malformed JSON-RPC requests
 * 3. **Adversarial params** — schema-invalid params per method
 *
 * Uses the same `{surface_source, roles}` config as `describe_adversarial_auth`
 * and `describe_adversarial_input`. No DB needed — uses stub deps.
 *
 * @module
 */

import { test, assert, describe } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';

import type {
	AppSurfaceRpcEndpoint,
	AppSurfaceRpcMethod,
	AppSurfaceSpec
} from '../http/surface.ts';
import {
	is_keeper_auth,
	is_public_auth,
	is_role_auth,
	type RouteAuth
} from '../http/auth_shape.ts';
import { JSONRPC_ERROR_CODES } from '../http/jsonrpc_errors.ts';
import { create_auth_test_apps, select_auth_app } from './auth_apps.ts';
import {
	BUILTIN_CREDENTIAL_TYPES,
	type BuiltinCredentialType
} from '../auth/credential_type_schema.ts';
import { generate_valid_body } from './schema_generators.ts';
import type { RpcAction } from '../actions/action_types.ts';
import type { RouteSpec } from '../http/route_spec.ts';
import { create_rpc_endpoint } from '../actions/action_rpc.ts';
import { format_route_key } from '../http/surface_query.ts';
import { noop_notification_sender } from '../actions/notification_sender.ts';
import {
	create_rpc_post_init,
	create_rpc_get_url,
	assert_jsonrpc_error_response
} from './rpc_helpers.ts';
import {
	assert_rpc_envelope_refusal,
	create_rpc_envelope_cases,
	generate_rpc_params_test_cases,
	to_rpc_envelope_request
} from './rpc_envelope_cases.ts';
import { expected_invalid_reason } from './adversarial_input_cases.ts';

// --- Types ---

/** Options for `describe_rpc_attack_surface_tests`. */
export interface RpcAttackSurfaceOptions {
	/** The app surface bundle (surface + route specs + middleware specs + rpc_endpoints). */
	surface_source: AppSurfaceSpec;
	/** All roles in the app (e.g. `['admin', 'keeper']`). */
	roles: Array<string>;
	/**
	 * Valid params per method (method name → params), in place of the
	 * generated base — for an input whose valid shape the generator can't
	 * reach. They seed the adversarial params cases and are the params of the
	 * auth cases that send any. Each must pass the method's input schema: in the params
	 * group one that doesn't throws at collection, naming the method; in
	 * "correct auth passes" its 400 fails the method's test, the handler
	 * unreached. The params cases are sent as a single-actor principal, so an
	 * override omits `acting`. The cross-process twin is
	 * `RpcAdversarialCrossTestOptions.input_overrides`.
	 */
	input_overrides?: ReadonlyMap<string, Record<string, unknown>>;
}

// --- Helpers ---

/** Filter RPC methods that require any form of authentication. */
const filter_protected_rpc_methods = (
	endpoint: AppSurfaceRpcEndpoint
): Array<AppSurfaceRpcMethod> => endpoint.methods.filter((m) => !is_public_auth(m.auth));

/** Filter RPC methods that declare a role gate (`auth.roles?.length`). */
const filter_role_rpc_methods = (endpoint: AppSurfaceRpcEndpoint): Array<AppSurfaceRpcMethod> =>
	endpoint.methods.filter((m) => is_role_auth(m.auth));

/** Each RPC method whose gate admits the daemon token, paired with each builtin type it omits. */
const to_keeper_refusal_cases = (
	endpoint: AppSurfaceRpcEndpoint
): Array<{ method: AppSurfaceRpcMethod; refused: BuiltinCredentialType }> =>
	endpoint.methods
		.filter((m) => is_keeper_auth(m.auth))
		.flatMap((method) =>
			BUILTIN_CREDENTIAL_TYPES.filter((t) => !method.auth.credential_types?.includes(t)).map(
				(refused) => ({ method, refused })
			)
		);

/** Find the `RpcAction` source spec for a surface method. */
const find_rpc_action = (
	rpc_endpoint_specs: AppSurfaceSpec['rpc_endpoints'],
	endpoint_path: string,
	method_name: string
): RpcAction | undefined => {
	const ep = rpc_endpoint_specs.find((e) => e.path === endpoint_path);
	return ep?.actions.find((a) => a.spec.method === method_name);
};

/**
 * The params an auth probe sends: the method's `input_overrides` entry, or
 * generated ones, `undefined` for a void input or a method with no `RpcAction`.
 */
const to_valid_params = (
	options: RpcAttackSurfaceOptions,
	endpoint_path: string,
	method_name: string
): Record<string, unknown> | undefined => {
	const override = options.input_overrides?.get(method_name);
	if (override) return override;
	const action = find_rpc_action(options.surface_source.rpc_endpoints, endpoint_path, method_name);
	return action && generate_valid_body(action.spec.input);
};

/** The key a recording stub notes its call under: the endpoint path and method. */
const to_reached_key = (endpoint_path: string, method_name: string): string =>
	`${endpoint_path} ${method_name}`;

/**
 * A stub handler's answer: a value generated to pass the action's output
 * schema (`generate_valid_body`; `null` for a null output), so DEV output
 * validation has nothing to report. An output the generator can't reach
 * makes the handler throw, naming the action — the method's "correct auth
 * passes" test fails on the 500, and a logged-error gate on the log line.
 */
const create_stub_output = (action: RpcAction): (() => unknown) => {
	try {
		const output = generate_valid_body(action.spec.output) ?? null;
		return () => output;
	} catch (error) {
		const message = `stub handler for '${action.spec.method}' has no generated output: ${to_error_message(error)}`;
		return () => {
			throw new Error(message);
		};
	}
};

/**
 * The route specs with every RPC endpoint's routes rebuilt over its actions,
 * each handler swapped for a stub that records its call in `reached` and
 * answers a generated schema-valid output (`create_stub_output`), so a test
 * that the handler is reached never depends on what the handler would do
 * over stub deps (a live re-read's 401). Each endpoint's routes take the
 * place of its first route in the list, matched on method and path, so
 * another route at the endpoint's path stays; the rest of the list is kept
 * in order. The endpoints mount with no rate limiters, a silent logger, and
 * the no-op notification sender.
 *
 * @param route_specs - the app's route specs, the endpoints' routes among them
 * @param rpc_endpoint_specs - the endpoints whose handlers are stubbed
 * @param reached - where each stub records its call (`to_reached_key`)
 * @returns the route specs with the endpoints rebuilt
 */
const stub_rpc_endpoint_handlers = (
	route_specs: Array<RouteSpec>,
	rpc_endpoint_specs: AppSurfaceSpec['rpc_endpoints'],
	reached: Set<string>
): Array<RouteSpec> => {
	const log = new Logger('test:rpc_attack_surface', { level: 'off' });
	// each endpoint's rebuilt routes, keyed by every `METHOD path` they serve
	const rebuilt_by_key: Map<string, Array<RouteSpec>> = new Map();
	for (const endpoint of rpc_endpoint_specs) {
		const rebuilt = create_rpc_endpoint({
			// no revoke is staged against these sequential requests, so no refusal to record
			record_role_snapshot_refusal: null,
			path: endpoint.path,
			actions: endpoint.actions.map((action): RpcAction => {
				const answer = create_stub_output(action);
				return {
					spec: action.spec,
					handler: () => {
						reached.add(to_reached_key(endpoint.path, action.spec.method));
						return answer();
					}
				};
			}),
			log,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			notification_sender: noop_notification_sender
		});
		for (const spec of rebuilt) rebuilt_by_key.set(format_route_key(spec), rebuilt);
	}
	const mounted: Set<Array<RouteSpec>> = new Set();
	return route_specs.flatMap((spec): Array<RouteSpec> => {
		const rebuilt = rebuilt_by_key.get(format_route_key(spec));
		if (!rebuilt) return [spec];
		if (mounted.has(rebuilt)) return [];
		mounted.add(rebuilt);
		return rebuilt;
	});
};

// --- Auth enforcement ---

/**
 * Generate adversarial auth enforcement tests for RPC endpoints.
 *
 * For each endpoint, iterates methods with auth requirements and fires
 * JSON-RPC envelopes with wrong/missing credentials. Auth errors are
 * JSON-RPC format: `{jsonrpc, id, error: {code, message}}`.
 *
 * Describe blocks:
 * - unauthenticated → error code -32001 — every protected method
 * - wrong role → error code -32002 — every role method with non-matching roles
 * - authenticated without role → -32002 — every role method, no-role context
 * - keeper rejects non-daemon credentials → -32002 — each builtin type the gate omits
 * - correct auth passes — every protected method, sent valid params by the
 *   app its auth admits, reaches its handler, a recording stub
 *   (`stub_rpc_endpoint_handlers`), at 200
 */
const describe_rpc_auth = (options: RpcAttackSurfaceOptions): void => {
	const { roles } = options;
	const { surface, route_specs, rpc_endpoints: rpc_endpoint_specs } = options.surface_source;

	// vitest fails a `describe` that holds no test, so each is registered only
	// when it has one
	if (!surface.rpc_endpoints.some((e) => filter_protected_rpc_methods(e).length > 0)) return;

	const apps = create_auth_test_apps(route_specs, roles);
	const reached: Set<string> = new Set();
	const stubbed_apps = create_auth_test_apps(
		stub_rpc_endpoint_handlers(route_specs, rpc_endpoint_specs, reached),
		roles
	);

	describe('RPC auth enforcement', () => {
		for (const endpoint of surface.rpc_endpoints) {
			const protected_methods = filter_protected_rpc_methods(endpoint);
			if (protected_methods.length === 0) continue;

			const role_methods = filter_role_rpc_methods(endpoint);

			describe(endpoint.path, () => {
				describe('unauthenticated → JSON-RPC error', () => {
					for (const method of protected_methods) {
						test(`${method.name} (${format_auth(method.auth)})`, async () => {
							const res = await apps.public.request(
								endpoint.path,
								create_rpc_post_init(method.name)
							);
							assert.strictEqual(res.status, 401, `${method.name} should return 401`);
							const body = await res.json();
							assert_jsonrpc_error_response(body, JSONRPC_ERROR_CODES.unauthenticated);
						});
					}
				});

				if (role_methods.length > 0) {
					const wrong_role_cases = role_methods.flatMap((method) => {
						const required_roles = method.auth.roles ?? [];
						return roles
							.filter((r) => !required_roles.includes(r))
							.map((wrong_role) => ({ method, required_roles, wrong_role }));
					});
					if (wrong_role_cases.length > 0) {
						describe('wrong role → forbidden', () => {
							for (const { method, required_roles, wrong_role } of wrong_role_cases) {
								test(`${method.name} (${wrong_role} instead of ${required_roles.join(
									'|'
								)})`, async () => {
									const app = apps.by_role.get(wrong_role);
									if (!app) throw new Error(`No test app for role '${wrong_role}'`);
									// Send valid params so the probe varies only the role. Dispatcher
									// ordering is 401 → authz → 403 → 429 → 400, so the role gate
									// trips ahead of validation regardless; valid params also keep the
									// authorization phase from answering `actor_required` first.
									const params = to_valid_params(options, endpoint.path, method.name);
									const res = await app.request(
										endpoint.path,
										create_rpc_post_init(method.name, params)
									);
									assert.strictEqual(res.status, 403, `${method.name} should return 403`);
									const body = await res.json();
									assert_jsonrpc_error_response(body, JSONRPC_ERROR_CODES.forbidden);
								});
							}
						});
					}

					describe('authenticated without role → forbidden', () => {
						for (const method of role_methods) {
							test(`${method.name} (${(method.auth.roles ?? []).join('|')})`, async () => {
								// Send valid params so we trip the role gate (403), not input
								// validation (400).
								const params = to_valid_params(options, endpoint.path, method.name);
								const res = await apps.authed.request(
									endpoint.path,
									create_rpc_post_init(method.name, params)
								);
								assert.strictEqual(res.status, 403, `${method.name} should return 403`);
								const body = await res.json();
								assert_jsonrpc_error_response(body, JSONRPC_ERROR_CODES.forbidden);
							});
						}
					});
				}

				const keeper_refusal_cases = to_keeper_refusal_cases(endpoint);
				if (keeper_refusal_cases.length > 0) {
					describe('keeper rejects non-daemon credentials', () => {
						for (const { method, refused } of keeper_refusal_cases) {
							const params = to_valid_params(options, endpoint.path, method.name);
							test(`${method.name} rejects ${refused} credential`, async () => {
								const res = await apps.by_credential_type
									.get(refused)!
									.request(endpoint.path, create_rpc_post_init(method.name, params));
								assert.strictEqual(
									res.status,
									403,
									`${method.name} should reject ${refused} credential`
								);
								const body = await res.json();
								assert_jsonrpc_error_response(body, JSONRPC_ERROR_CODES.forbidden);
							});
						}
					});
				}

				describe('correct auth passes', () => {
					for (const method of protected_methods) {
						test(method.name, async () => {
							const action = find_rpc_action(rpc_endpoint_specs, endpoint.path, method.name);
							assert.ok(
								action,
								`surface has method '${method.name}' but no matching RpcAction in rpc_endpoints`
							);
							const params = to_valid_params(options, endpoint.path, method.name);
							const key = to_reached_key(endpoint.path, method.name);
							reached.delete(key);
							const app = select_auth_app(stubbed_apps, method.auth);
							const res = await app.request(
								endpoint.path,
								create_rpc_post_init(method.name, params)
							);
							const text = await res.text();
							assert.ok(
								reached.has(key),
								`${method.name} should reach its handler, got ${res.status}: ${text}`
							);
							// a stub with no generated output throws, naming why, in the 500's body
							assert.strictEqual(res.status, 200, `${method.name} should answer 200, got: ${text}`);
						});
					}
				});

				// also test GET for read methods with auth
				const protected_reads = protected_methods.filter((m) => !m.side_effects);
				if (protected_reads.length > 0) {
					describe('GET unauthenticated → JSON-RPC error', () => {
						for (const method of protected_reads) {
							test(`${method.name} (GET)`, async () => {
								const url = create_rpc_get_url(endpoint.path, method.name);
								const res = await apps.public.request(url);
								assert.strictEqual(res.status, 401, `GET ${method.name} should return 401`);
								const body = await res.json();
								assert_jsonrpc_error_response(body, JSONRPC_ERROR_CODES.unauthenticated);
							});
						}
					});
				}
			});
		}
	});
};

// --- Adversarial envelopes ---

/**
 * Generate adversarial envelope tests for RPC endpoints.
 *
 * Runs `create_rpc_envelope_cases` for each endpoint: the dispatcher's
 * envelope parsing, method lookup, and GET read restriction.
 */
const describe_rpc_adversarial_envelopes = (options: RpcAttackSurfaceOptions): void => {
	const { roles } = options;
	const { surface, route_specs } = options.surface_source;

	// an endpoint may have no case, and vitest fails a `describe` that holds no test
	const endpoint_cases = surface.rpc_endpoints
		.map((endpoint) => ({ endpoint, cases: create_rpc_envelope_cases(endpoint) }))
		.filter(({ cases }) => cases.length > 0);
	if (endpoint_cases.length === 0) return;

	const public_apps = create_auth_test_apps(route_specs, []);
	const authed_apps = create_auth_test_apps(route_specs, roles);

	describe('RPC adversarial envelopes', () => {
		for (const { endpoint, cases } of endpoint_cases) {
			describe(endpoint.path, () => {
				for (const c of cases) {
					test(c.name, async () => {
						const app =
							c.as === 'anonymous'
								? public_apps.public
								: select_auth_app(authed_apps, c.method.auth);
						const { url, init } = to_rpc_envelope_request(endpoint.path, c);
						const res = await app.request(url, init);
						assert_rpc_envelope_refusal(res.status, await res.json(), c);
					});
				}
			});
		}
	});
};

// --- Adversarial params ---

/**
 * Generate adversarial params validation tests for RPC endpoints.
 *
 * For each method, generates test cases from its input schema (wrong types,
 * missing fields, format violations, a key a void input refuses) and wraps them
 * in valid JSON-RPC envelopes, via `generate_rpc_params_test_cases`;
 * a method's `input_overrides` entry, when given, is the base they're built from.
 * Each owes 400 `invalid_params` with the broken field's declared
 * `invalid_reason` as `data.reason`, or no reason (`expected_invalid_reason`).
 */
const describe_rpc_adversarial_params = (options: RpcAttackSurfaceOptions): void => {
	const { roles } = options;
	const { surface, route_specs, rpc_endpoints: rpc_endpoint_specs } = options.surface_source;

	const apps = create_auth_test_apps(route_specs, roles);
	let total_cases = 0;

	describe('RPC adversarial params', () => {
		for (const endpoint of surface.rpc_endpoints) {
			// a method may have no case, and vitest fails a `describe` that holds no test
			const methods = endpoint.methods
				.map((method) => {
					// look up the source RpcAction for the input schema
					const action = find_rpc_action(rpc_endpoint_specs, endpoint.path, method.name);
					const test_cases = action
						? generate_rpc_params_test_cases(action.spec.input, {
								base: options.input_overrides?.get(method.name),
								label: method.name
							})
						: [];
					return { method, action, test_cases };
				})
				.filter(({ action, test_cases }) => !action || test_cases.length > 0);
			if (methods.length === 0) continue;

			describe(endpoint.path, () => {
				for (const { method, action, test_cases } of methods) {
					if (!action) {
						test(`${method.name} — missing RpcAction source spec`, () => {
							assert.fail(
								`surface has method '${method.name}' but no matching RpcAction in rpc_endpoints`
							);
						});
						continue;
					}

					total_cases += test_cases.length;

					const app = select_auth_app(apps, method.auth);

					describe(method.name, () => {
						for (const tc of test_cases) {
							test(tc.label, async () => {
								const res = await app.request(
									endpoint.path,
									create_rpc_post_init(method.name, tc.body)
								);
								assert.strictEqual(
									res.status,
									400,
									`Expected 400 for ${method.name} [${tc.label}], got ${res.status}`
								);
								const body = await res.json();
								assert_jsonrpc_error_response(body, JSONRPC_ERROR_CODES.invalid_params);
								// the broken field's declared reason, or none
								const data = (body as { error: { data?: unknown } }).error.data;
								const reason =
									typeof data === 'object' && data !== null
										? (data as { reason?: unknown }).reason
										: undefined;
								assert.strictEqual(
									reason,
									expected_invalid_reason(action.spec.input, tc),
									`data.reason for ${method.name} [${tc.label}]`
								);
							});
						}
					});
				}
			});
		}

		test('generated RPC params test cases', () => {
			if (surface.rpc_endpoints.some((ep) => ep.methods.length > 0)) {
				assert.ok(
					total_cases > 0,
					'No RPC params test cases generated — schema walking may be broken'
				);
			}
		});
	});
};

// --- Helpers (formatting) ---

/** Format a `RouteAuth` as a human-readable label. */
const format_auth = (auth: RouteAuth): string => {
	if (is_public_auth(auth)) return 'public';
	const parts: Array<string> = [];
	parts.push(`account:${auth.account}`);
	parts.push(`actor:${auth.actor}`);
	if (auth.roles?.length) parts.push(`roles:${auth.roles.join('|')}`);
	if (auth.credential_types?.length) parts.push(`creds:${auth.credential_types.join('|')}`);
	return parts.join(' ');
};

// --- Public API ---

/**
 * Run the standard RPC attack surface test suite.
 *
 * Generates 3 test groups:
 * 1. Auth enforcement — per-method auth checks via JSON-RPC envelopes
 * 2. Adversarial envelopes — malformed JSON-RPC requests
 * 3. Adversarial params — schema-invalid params per method
 *
 * Registers one skipped test, naming the reason, when `surface.rpc_endpoints`
 * is empty.
 */
export const describe_rpc_attack_surface_tests = (options: RpcAttackSurfaceOptions): void => {
	if (options.surface_source.surface.rpc_endpoints.length === 0) {
		test.skip('RPC attack surface (no RPC endpoints declared)', () => {});
		return;
	}

	describe_rpc_auth(options);
	describe_rpc_adversarial_envelopes(options);
	describe_rpc_adversarial_params(options);
};
