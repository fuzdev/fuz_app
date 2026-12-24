import './assert_dev_env.ts';

/**
 * The standard attack surface suite (`describe_standard_attack_surface_tests`),
 * and the part of it that sends each protected route requests with the wrong and
 * the right auth (`describe_adversarial_auth`). Both run on stub deps, with no database.
 *
 * @module
 */

import { test, assert, describe } from 'vitest';

import {
	assert_surface_invariants,
	assert_rpc_ws_surface_invariants,
	assert_surface_security_policy,
	type SurfaceSecurityPolicyOptions
} from './surface_invariants.ts';
import { describe_adversarial_input } from './adversarial_input.ts';
import { describe_adversarial_404 } from './adversarial_404.ts';
import { create_auth_test_apps, create_route_skip_filter, select_auth_app } from './auth_apps.ts';
import {
	resolve_valid_path,
	to_route_content_type,
	type RouteParamValues
} from './schema_generators.ts';
import {
	assert_surface_matches_snapshot,
	assert_surface_deterministic,
	assert_only_expected_public_routes,
	assert_full_middleware_stack,
	assert_error_schema_valid,
	assert_error_response_declared
} from './assertions.ts';
import { get_route_error_map } from '../http/route_errors.ts';
import type { RouteSpec } from '../http/route_spec.ts';
import type { AppSurfaceSpec } from '../http/surface.ts';
import {
	filter_protected_routes,
	filter_role_routes,
	filter_credential_gated_routes,
	format_route_key
} from '../http/surface_query.ts';
import {
	BUILTIN_CREDENTIAL_TYPES,
	CREDENTIAL_TYPE_SESSION
} from '../auth/credential_type_schema.ts';
import {
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_INSUFFICIENT_PERMISSIONS,
	ERROR_CREDENTIAL_TYPE_REQUIRED
} from '../http/error_schemas.ts';
// --- Adversarial test runner ---

/**
 * What the apps of `create_auth_test_apps` set on the answer to a request no
 * route matched, a copy of the name in `testing/auth_apps.ts`.
 */
const ROUTE_NOT_REGISTERED_HEADER = 'x-fuz-test-route-not-registered';

/**
 * The route specs by `'METHOD /path'`, so a generated request can reach a
 * route's `params` schema and fill its path with values the route accepts.
 */
const build_route_spec_lookup = (route_specs: Array<RouteSpec>): Map<string, RouteSpec> => {
	const lookup: Map<string, RouteSpec> = new Map();
	for (const spec of route_specs) {
		lookup.set(format_route_key(spec), spec);
	}
	return lookup;
};

export interface AdversarialTestOptions {
	surface_source: AppSurfaceSpec;
	/** All roles in the app (e.g. `['admin', 'keeper']`). */
	roles: Array<string>;
	/**
	 * Routes to skip, in `'METHOD /path'` form, for one no generated request can
	 * drive, such as a handler that needs seeded state. A path param only a
	 * particular value fits goes in `param_values` instead. An entry naming no
	 * route on the surface throws at collection.
	 */
	skip_routes?: Array<string>;
	/**
	 * Path param values used before the generated ones, needed where a param's
	 * schema or `{re}` refuses the generated value (`RouteParamValues`).
	 */
	param_values?: RouteParamValues;
}

/**
 * Register tests of each route's auth gates, against apps whose auth context is
 * preset (`create_auth_test_apps`). Registers nothing when every route is public
 * or skipped.
 *
 * - unauthenticated → 401: every protected route
 * - wrong role → 403: every role route a session can reach, once with each role
 *   in `roles` that the route doesn't admit
 * - authenticated without role → 403: the same routes, holding no role
 * - credential-gated routes reject a disallowed credential → 403: every route
 *   declaring `auth.credential_types`, sent the first builtin credential type it
 *   refuses. One that admits them all is reported as a skip.
 * - correct auth passes guard: every protected route answers none of 401, 403,
 *   and 415, and what it does answer passes `assert_error_response_declared`
 *
 * Each refusal must be one the route's error map declares.
 *
 * @throws Error at collection when a `skip_routes` entry names no route
 */
export const describe_adversarial_auth = (options: AdversarialTestOptions): void => {
	const { surface_source, roles } = options;
	const { surface, route_specs, route_error_maps } = surface_source;
	const is_skipped = create_route_skip_filter(
		'describe_adversarial_auth',
		options.skip_routes,
		surface.routes
	);
	const protected_routes = filter_protected_routes(surface).filter((r) => !is_skipped(r));

	if (protected_routes.length === 0) return;

	const role_routes = filter_role_routes(surface).filter((r) => !is_skipped(r));
	const credential_gated_routes = filter_credential_gated_routes(surface).filter(
		(r) => !is_skipped(r)
	);

	// each route's error map (derived, middleware, and handler-specific), for response validation
	const error_schema_lookup = route_error_maps;

	const spec_lookup = build_route_spec_lookup(route_specs);
	/** A request path whose params the route's own schema accepts, so no case is answered 400 for its path. */
	const test_path = (route: { method: string; path: string }): string => {
		const key = format_route_key(route);
		return resolve_valid_path(
			route.path,
			spec_lookup.get(key)?.params,
			options.param_values?.[key]
		);
	};

	const apps = create_auth_test_apps(route_specs, roles);
	/**
	 * Carries the content type a real client sends, so the per-route
	 * content-type check (415) never answers ahead of the auth gate.
	 */
	const probe_init = (route: { method: string; raw_body?: boolean }): RequestInit => ({
		method: route.method,
		headers: { 'content-type': to_route_content_type(route) }
	});

	describe('adversarial HTTP auth enforcement', () => {
		describe('unauthenticated → 401', () => {
			for (const route of protected_routes) {
				test(format_route_key(route), async () => {
					const res = await apps.public.request(test_path(route), probe_init(route));
					assert.strictEqual(res.status, 401, format_route_key(route));
					const body = await res.json();
					assert.strictEqual(body.error, ERROR_AUTHENTICATION_REQUIRED);
					assert_error_schema_valid(error_schema_lookup, route, 401, body);
				});
			}
		});

		// Role routes whose role gate the role apps can reach. Those apps carry a
		// session, and the credential gate runs ahead of the role gate, so a route
		// that refuses sessions would answer `credential_type_required`. The
		// credential block below probes those.
		const role_only_routes = role_routes.filter(
			(r) =>
				!r.auth.credential_types?.length ||
				r.auth.credential_types.includes(CREDENTIAL_TYPE_SESSION)
		);

		// built first: vitest fails a `describe` that holds no test, which is
		// what a surface whose role routes admit every role would register
		const wrong_role_cases = role_only_routes.flatMap((route) => {
			const required_roles = route.auth.roles ?? [];
			return roles
				.filter((r) => !required_roles.includes(r))
				.map((wrong_role) => ({ route, required_roles, wrong_role }));
		});

		if (wrong_role_cases.length > 0) {
			describe('wrong role → 403', () => {
				for (const { route, required_roles, wrong_role } of wrong_role_cases) {
					test(`${route.method} ${route.path} (${wrong_role} instead of ${required_roles.join(
						'|'
					)})`, async () => {
						const app = apps.by_role.get(wrong_role);
						if (!app) throw new Error(`No test app for role '${wrong_role}'`);
						const res = await app.request(test_path(route), probe_init(route));
						assert.strictEqual(res.status, 403, format_route_key(route));
						const body = await res.json();
						assert.strictEqual(body.error, ERROR_INSUFFICIENT_PERMISSIONS);
						assert.deepStrictEqual(body.required_roles, required_roles);
						assert_error_schema_valid(error_schema_lookup, route, 403, body);
					});
				}
			});
		}

		if (role_only_routes.length > 0) {
			describe('authenticated without role → 403', () => {
				for (const route of role_only_routes) {
					test(format_route_key(route), async () => {
						const res = await apps.authed.request(test_path(route), probe_init(route));
						assert.strictEqual(res.status, 403, format_route_key(route));
						const body = await res.json();
						assert.strictEqual(body.error, ERROR_INSUFFICIENT_PERMISSIONS);
						assert.deepStrictEqual(body.required_roles, route.auth.roles ?? []);
						assert_error_schema_valid(error_schema_lookup, route, 403, body);
					});
				}
			});
		}

		if (credential_gated_routes.length > 0) {
			describe('credential-gated routes reject a disallowed credential → 403', () => {
				// Each route is probed on the first channel its own allowlist
				// omits, in `BUILTIN_CREDENTIAL_TYPES` order: a session for keeper's
				// `daemon_token` gate, an api token for the session-only routes —
				// which is the bearer channel those gates exist to refuse. The
				// credential gate runs ahead of the role gate, so the role the
				// channel apps hold doesn't matter.
				for (const route of credential_gated_routes) {
					const admitted = route.auth.credential_types ?? [];
					const refused = BUILTIN_CREDENTIAL_TYPES.find((t) => !admitted.includes(t));
					if (!refused) {
						// nothing to refuse, so reported as a skip: a route that reads as
						// gated but isn't is worth seeing in the run
						test.skip(`${route.method} ${route.path} (gate admits every builtin channel — nothing to refuse)`, () => {});
						continue;
					}
					test(`${route.method} ${route.path} (${refused})`, async () => {
						const res = await apps.by_credential_type
							.get(refused)!
							.request(test_path(route), probe_init(route));
						assert.strictEqual(res.status, 403, format_route_key(route));
						const body = await res.json();
						assert.strictEqual(body.error, ERROR_CREDENTIAL_TYPE_REQUIRED);
						assert.deepStrictEqual(body.required_credential_types, admitted);
						assert_error_schema_valid(error_schema_lookup, route, 403, body);
					});
				}
			});
		}

		describe('correct auth passes guard', () => {
			for (const route of protected_routes) {
				test(format_route_key(route), async () => {
					const res = await select_auth_app(apps, route.auth).request(
						test_path(route),
						probe_init(route)
					);
					// the handler runs on stub deps, so any status it answers is fine
					// but the gates' — and an error it answers must be one the route declares
					assert.notStrictEqual(res.status, 401, 'should not be 401 (auth rejected)');
					assert.notStrictEqual(res.status, 403, 'should not be 403 (role rejected)');
					assert.notStrictEqual(res.status, 415, 'should not be 415 (content type refused)');
					// a 404 is the handler's to answer, with a body or without, unless no route matched
					assert.ok(
						!res.headers.has(ROUTE_NOT_REGISTERED_HEADER),
						`route not registered: ${route.method} ${route.path}`
					);
					const spec = spec_lookup.get(format_route_key(route))!;
					await assert_error_response_declared(
						get_route_error_map(route_error_maps, spec),
						spec.jsonrpc ?? false,
						res,
						format_route_key(route)
					);
					// An SSE stream can stay open until its body is cancelled.
					// Only cancel streaming responses; regular JSON bodies don't need it.
					if (res.headers.get('Content-Type')?.includes('text/event-stream')) {
						await res.body?.cancel();
					}
				});
			}
		});
	});
};

// --- Standard attack surface test suite ---

export interface StandardAttackSurfaceOptions {
	surface_source: AppSurfaceSpec;
	/**
	 * Builds the bundle again, for the determinism test alone — the function
	 * `surface_source` came from.
	 */
	rebuild_surface_source: () => AppSurfaceSpec;
	/** Absolute path to the committed snapshot JSON file. */
	snapshot_path: string;
	/** Expected public routes, e.g. `['GET /health', 'POST /api/account/login']`. */
	expected_public_routes: Array<string>;
	/**
	 * The full middleware stack under `api_path_prefix`, by name and in order, e.g.
	 * `['body_limit', 'host', 'trusted_proxy', 'origin', 'session', 'request_context', 'bearer_auth']`.
	 * It includes a layer that some of the routes are carved out of.
	 */
	expected_api_middleware: Array<string>;
	/** All roles in the app (e.g. `['admin', 'keeper']`). */
	roles: Array<string>;
	/**
	 * Path prefix of the routes the middleware stack test checks. The test fails when
	 * no route is under it.
	 *
	 * @default '/api/'
	 */
	api_path_prefix?: string;
	/** Overrides for `assert_surface_security_policy`. */
	security_policy?: SurfaceSecurityPolicyOptions;
	/**
	 * Routes the three adversarial sub-suites skip, in `'METHOD /path'` form. The
	 * other groups still check them. See `AdversarialTestOptions.skip_routes`.
	 */
	skip_routes?: Array<string>;
	/** Path param values for the three adversarial sub-suites (`AdversarialTestOptions.param_values`). */
	param_values?: RouteParamValues;
}

/**
 * Register the standard attack surface suite. It needs no database.
 *
 * 1. Snapshot: the surface matches the committed JSON
 * 2. Determinism: building it again gives an equal surface
 * 3. Public routes: exactly the expected ones
 * 4. Middleware stack: every route under `api_path_prefix` runs the expected
 *    layers, less those that carve it out (`assert_full_middleware_stack`)
 * 5. Surface invariants of the routes (`assert_surface_invariants`)
 * 6. RPC and WebSocket surface invariants (`assert_rpc_ws_surface_invariants`)
 * 7. Security policy (`assert_surface_security_policy`)
 * 8. Adversarial auth (`describe_adversarial_auth`)
 * 9. Adversarial input (`describe_adversarial_input`)
 * 10. Adversarial 404 (`describe_adversarial_404`)
 *
 * @throws Error at collection when a `skip_routes` entry names no route
 */
export const describe_standard_attack_surface_tests = (
	options: StandardAttackSurfaceOptions
): void => {
	const {
		surface_source,
		rebuild_surface_source,
		snapshot_path,
		expected_public_routes,
		expected_api_middleware,
		roles,
		api_path_prefix = '/api/',
		security_policy,
		skip_routes,
		param_values
	} = options;

	const { surface } = surface_source;

	describe('attack surface snapshot', () => {
		test('matches committed snapshot', () => {
			assert_surface_matches_snapshot(surface, snapshot_path);
		});

		test('is deterministic', () => {
			assert_surface_deterministic(surface, () => rebuild_surface_source().surface);
		});
	});

	describe('attack surface structure', () => {
		test('only expected public routes', () => {
			assert_only_expected_public_routes(surface, expected_public_routes);
		});

		test('full middleware stack on API routes', () => {
			assert_full_middleware_stack(surface, api_path_prefix, expected_api_middleware);
		});

		test('surface invariants', () => {
			assert_surface_invariants(surface);
		});

		test('rpc/ws surface invariants', () => {
			assert_rpc_ws_surface_invariants(surface);
		});

		test('security policy', () => {
			assert_surface_security_policy(surface, security_policy);
		});
	});

	describe_adversarial_auth({ surface_source, roles, skip_routes, param_values });

	describe_adversarial_input({ surface_source, roles, skip_routes, param_values });

	describe_adversarial_404({ surface_source, roles, skip_routes, param_values });
};
