import './assert_dev_env.ts';

/**
 * Adversarial input validation testing for route specs.
 *
 * Fires the payloads `adversarial_input_cases.ts` generates against a test
 * app and asserts 400 responses before handlers are reached, each with a
 * code the route's own error map declares at 400 and a body its schema there
 * accepts.
 *
 * @module
 */

import { test, assert, describe } from 'vitest';
import { parse, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import type { RouteSpec } from '../http/route_spec.ts';
import type { AppSurfaceRoute } from '../http/surface.ts';
import {
	compile_route_param_pattern,
	parse_route_param,
	split_route_template
} from '../http/route_error_check.ts';
import {
	filter_routes_with_input,
	filter_routes_with_params,
	filter_routes_with_query,
	format_route_key
} from '../http/surface_query.ts';
import {
	ERROR_INVALID_REQUEST_BODY,
	ERROR_INVALID_JSON_BODY,
	ERROR_INVALID_ROUTE_PARAMS,
	ERROR_INVALID_QUERY_PARAMS
} from '../http/error_schemas.ts';
import { create_auth_test_apps, create_route_skip_filter, select_auth_app } from './auth_apps.ts';
import type { AdversarialTestOptions } from './attack_surface.ts';
import { assert_error_schema_valid } from './assertions.ts';
import {
	resolve_valid_path,
	to_object_schema_view,
	to_route_content_type
} from './schema_generators.ts';
import {
	generate_input_test_cases,
	generate_params_test_cases,
	generate_query_test_cases
} from './adversarial_input_cases.ts';

// --- URL helpers ---

/**
 * The path of a params case: the route's path filled by `resolve_valid_path` with the case's
 * params, and with the `supplied` value of a param the case doesn't hold. A generated value its
 * param's `{re}` refuses is left for `resolve_valid_path` to generate again.
 *
 * @throws Error when the broken param's own `{re}` refuses its broken value, so that no request
 *   carrying it reaches the route, and when `resolve_valid_path` refuses a value
 */
const build_params_case_path = (
	route: { method: string; path: string },
	params_schema: AnySchema,
	params: Record<string, string>,
	supplied: Readonly<Record<string, string>> | undefined
): string => {
	const view = to_object_schema_view(params_schema, 'adversarial_input: the params schema');
	const values: Record<string, string> = { ...supplied };
	// a field of the schema that is no param of the path has nowhere to go
	for (const segment of split_route_template(route.path)) {
		const param = parse_route_param(segment);
		if (!param || !Object.hasOwn(params, param.name)) continue;
		const { name, pattern } = param;
		const value = params[name]!;
		// already in `values`, and `resolve_valid_path` names it if refused
		if (supplied && Object.hasOwn(supplied, name) && supplied[name] === value) continue;
		if (pattern !== null && !compile_route_param_pattern(pattern).test(encodeURIComponent(value))) {
			// only the broken param's value is one its schema refuses
			if (!parse(view.field_schema(name)!, value).ok) {
				throw new Error(
					`adversarial_input: the params case of '${format_route_key(route)}' breaks the param \`${name}\` with ${JSON.stringify(
						value
					)}, which its pattern \`{${pattern}}\` refuses, so the request would reach no route — list the route in the suite's \`skip_routes\`, which skips its other cases too`
				);
			}
			// a generated value: `resolve_valid_path` tries its own, and names that one if refused
			continue;
		}
		values[name] = value;
	}
	return resolve_valid_path(route.path, params_schema, values);
};

/** Build a URL with query string parameters. */
const build_query_url = (path: string, query: Record<string, string>): string => {
	const search = new URLSearchParams(query).toString();
	return search ? `${path}?${search}` : path;
};

/** Throws on a route the surface declares a schema for and its spec doesn't, naming each. */
const assert_routes_have_schema = (
	routes: ReadonlyArray<AppSurfaceRoute>,
	spec_lookup: ReadonlyMap<string, RouteSpec>,
	schema: 'input' | 'params' | 'query'
): void => {
	const missing = routes.map(format_route_key).filter((key) => !spec_lookup.get(key)?.[schema]);
	if (missing.length === 0) return;
	throw new Error(
		`adversarial_input: surface routes with ${schema} have no matching RouteSpec${
			schema === 'input' ? '' : ` ${schema} schema`
		}: ${missing.join(', ')}`
	);
};

// --- Test runner ---

/**
 * Registers the input body, params and query validation tests of every route not
 * in `skip_routes`. Each request carries the auth its route requires, so the
 * auth guards pass and the validation answers.
 *
 * @throws Error at collection when no valid body, params or query can be generated
 *   for a route: supply a path param in `param_values`, or list the route in
 *   `skip_routes`. Also when `surface` declares an input, params or query schema for a
 *   route and `route_specs` has none for it.
 */
export const describe_adversarial_input = (options: AdversarialTestOptions): void => {
	const { surface_source, roles } = options;
	const { surface, route_specs, route_error_maps } = surface_source;
	const is_skipped = create_route_skip_filter(
		'describe_adversarial_input',
		options.skip_routes,
		surface.routes
	);

	const routes_with_input = filter_routes_with_input(surface).filter((r) => !is_skipped(r));
	const routes_with_params = filter_routes_with_params(surface).filter((r) => !is_skipped(r));
	const routes_with_query = filter_routes_with_query(surface).filter((r) => !is_skipped(r));

	if (
		routes_with_input.length === 0 &&
		routes_with_params.length === 0 &&
		routes_with_query.length === 0
	)
		return;

	// lookup RouteSpec by method+path for schema access
	const spec_lookup: Map<string, RouteSpec> = new Map();
	for (const spec of route_specs) {
		spec_lookup.set(format_route_key(spec), spec);
	}
	assert_routes_have_schema(routes_with_input, spec_lookup, 'input');
	assert_routes_have_schema(routes_with_params, spec_lookup, 'params');
	assert_routes_have_schema(routes_with_query, spec_lookup, 'query');

	const apps = create_auth_test_apps(route_specs, roles);

	describe('adversarial input validation', () => {
		// --- Input body tests ---

		if (routes_with_input.length > 0) {
			let input_test_count = 0;

			describe('input body', () => {
				for (const route of routes_with_input) {
					const key = format_route_key(route);
					const spec = spec_lookup.get(key)!;

					const test_cases = generate_input_test_cases(spec.input);
					if (test_cases.length === 0) continue;
					input_test_count += test_cases.length;

					const app = select_auth_app(apps, route.auth);
					const base_url = resolve_valid_path(route.path, spec.params, options.param_values?.[key]);
					// TODO dead: `apply_route_specs` refuses a `GET` with an input
					const is_get = route.method === 'GET';

					describe(key, () => {
						for (const tc of test_cases) {
							test(tc.label, async () => {
								let res: Response;
								if (is_get) {
									const params_json = JSON.stringify(tc.body);
									const url = `${base_url}?params=${encodeURIComponent(params_json)}`;
									res = await app.request(url, { method: 'GET' });
								} else {
									res = await app.request(base_url, {
										method: route.method,
										headers: { 'Content-Type': 'application/json' },
										body: JSON.stringify(tc.body)
									});
								}
								assert.strictEqual(
									res.status,
									400,
									`Expected 400 for ${key} [${tc.label}], got ${res.status}`
								);
								const body = await res.json();
								const expected_error =
									is_get && tc.expected_error === ERROR_INVALID_JSON_BODY
										? ERROR_INVALID_REQUEST_BODY
										: tc.expected_error;
								assert.strictEqual(
									body.error,
									expected_error,
									`Expected ${expected_error} for ${key} [${tc.label}], got: ${body.error}`
								);
								assert_error_schema_valid(route_error_maps, route, 400, body);
							});
						}
					});
				}

				test('generated input test cases', () => {
					assert.ok(
						input_test_count > 0,
						'No input test cases generated — schema walking may be broken'
					);
				});
			});
		}

		// --- Params tests ---

		if (routes_with_params.length > 0) {
			let params_test_count = 0;

			describe('params', () => {
				for (const route of routes_with_params) {
					const key = format_route_key(route);
					const params_schema = spec_lookup.get(key)!.params!;

					const test_cases = generate_params_test_cases(params_schema, options.param_values?.[key]);
					if (test_cases.length === 0) continue;
					params_test_count += test_cases.length;

					const app = select_auth_app(apps, route.auth);

					describe(key, () => {
						for (const tc of test_cases) {
							test(tc.label, async () => {
								const url = build_params_case_path(
									route,
									params_schema,
									tc.params,
									options.param_values?.[key]
								);
								const res = await app.request(url, {
									method: route.method,
									headers: { 'content-type': to_route_content_type(route) }
								});
								assert.strictEqual(
									res.status,
									400,
									`Expected 400 for ${key} [${tc.label}], got ${res.status}`
								);
								const body = await res.json();
								assert.strictEqual(
									body.error,
									ERROR_INVALID_ROUTE_PARAMS,
									`Expected ${ERROR_INVALID_ROUTE_PARAMS} for ${key} [${tc.label}], got: ${
										body.error
									}`
								);
								assert_error_schema_valid(route_error_maps, route, 400, body);
							});
						}
					});
				}

				// params coverage check is softer — not all param routes have format constraints
				if (params_test_count === 0) {
					test('no params test cases generated (all params unconstrained)', () => {
						// informational — unconstrained string params accept any value
						assert.ok(true);
					});
				}
			});
		}

		// --- Query tests ---

		if (routes_with_query.length > 0) {
			let query_test_count = 0;

			describe('query params', () => {
				for (const route of routes_with_query) {
					const key = format_route_key(route);
					const spec = spec_lookup.get(key)!;

					const test_cases = generate_query_test_cases(spec.query!);
					if (test_cases.length === 0) continue;
					query_test_count += test_cases.length;

					const app = select_auth_app(apps, route.auth);
					const base_url = resolve_valid_path(route.path, spec.params, options.param_values?.[key]);

					describe(key, () => {
						for (const tc of test_cases) {
							test(tc.label, async () => {
								const url = build_query_url(base_url, tc.query);
								const res = await app.request(url, {
									method: route.method,
									headers: { 'content-type': to_route_content_type(route) }
								});
								assert.strictEqual(
									res.status,
									400,
									`Expected 400 for ${key} [${tc.label}], got ${res.status}`
								);
								const body = await res.json();
								assert.strictEqual(
									body.error,
									ERROR_INVALID_QUERY_PARAMS,
									`Expected ${ERROR_INVALID_QUERY_PARAMS} for ${key} [${tc.label}], got: ${
										body.error
									}`
								);
								assert_error_schema_valid(route_error_maps, route, 400, body);
							});
						}
					});
				}

				// query coverage check is softer — not all query routes have format constraints
				if (query_test_count === 0) {
					test('no query test cases generated (all query params unconstrained)', () => {
						// informational — unconstrained string query params accept any value
						assert.ok(true);
					});
				}
			});
		}
	});
};
