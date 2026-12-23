import './assert_dev_env.ts';

/**
 * Assertions over an app's surface and its error responses, called inside a
 * `test()`: the snapshot, the public routes, the middleware stacks, and the
 * errors each route declares.
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert } from 'vitest';
import { type AnySchema, parse } from '@fuzdev/fuz_schema/schema.ts';

import type { AppSurface, AppSurfaceRoute } from '../http/surface.ts';
import type { RouteErrorMap } from '../http/route_errors.ts';
import { format_route_key } from '../http/surface_query.ts';
import { is_public_auth } from '../http/auth_shape.ts';
import {
	check_route_error,
	format_route_error_check,
	is_error_status,
	is_json_response
} from '../http/route_error_check.ts';
import {
	middleware_applies,
	middleware_carves_out,
	middleware_spec_applies
} from '../http/schema_helpers.ts';

/**
 * Resolve an absolute path relative to the caller's module.
 *
 * @param import_meta_url - the caller's `import.meta.url`
 */
export const resolve_fixture_path = (filename: string, import_meta_url: string): string =>
	resolve(dirname(fileURLToPath(import_meta_url)), filename);

/**
 * Assert that a surface deep-equals its committed JSON snapshot. The failure
 * message says to run `gro gen`.
 *
 * @param surface - the live surface to check
 * @param snapshot_path - absolute path to the committed JSON snapshot
 * @throws AssertionError when they differ
 * @throws Error when the snapshot can't be read or isn't JSON
 */
export const assert_surface_matches_snapshot = (
	surface: AppSurface,
	snapshot_path: string
): void => {
	const committed = JSON.parse(readFileSync(snapshot_path, 'utf-8'));
	assert.deepStrictEqual(
		surface,
		committed,
		'Attack surface changed! Run `gro gen` to update the snapshot, then review the diff.'
	);
};

/**
 * Verify surface generation is deterministic: built again, it equals `surface`.
 *
 * @param surface - the surface as first built
 * @param rebuild_surface - what built it
 */
export const assert_surface_deterministic = (
	surface: AppSurface,
	rebuild_surface: () => AppSurface
): void => {
	assert.deepStrictEqual(rebuild_surface(), surface);
};

/**
 * Assert that a surface's public routes are exactly the expected ones. A route
 * with optional auth isn't public (`is_public_auth`).
 *
 * @param expected_public - route keys, e.g. `['GET /health', 'POST /api/account/login']`
 * @throws AssertionError naming the unexpected routes, or else the missing ones
 */
export const assert_only_expected_public_routes = (
	surface: AppSurface,
	expected_public: Array<string>
): void => {
	const expected = new Set(expected_public);
	const actual_public = surface.routes
		.filter((r) => is_public_auth(r.auth))
		.map((r) => format_route_key(r));

	const unexpected = actual_public.filter((r) => !expected.has(r));
	const missing = expected_public.filter((r) => !actual_public.includes(r));

	assert.strictEqual(unexpected.length, 0, `Unexpected public routes: ${unexpected.join(', ')}`);
	assert.strictEqual(missing.length, 0, `Expected public routes missing: ${missing.join(', ')}`);
};

/**
 * The schema a route's error map has at a status, or `undefined` when the route
 * declares no error there.
 *
 * @param lookup - each route's error map by its key (`AppSurfaceSpec.route_error_maps`)
 */
export const get_route_error_schema = (
	lookup: ReadonlyMap<string, RouteErrorMap>,
	route: AppSurfaceRoute,
	status: number
): AnySchema | undefined => {
	return lookup.get(format_route_key(route))?.schemas[status];
};

/**
 * Assert that a route declares an error at a status and that a body parses
 * against its schema there. That schema is the union of the errors declared at
 * the status, so a body whose `error` code the route doesn't declare there fails.
 *
 * @param lookup - each route's error map by its key (`AppSurfaceSpec.route_error_maps`)
 * @param body - the parsed response body
 * @throws AssertionError when the route declares no error at the status
 * @throws Error with the parse's issues when the body doesn't match
 */
export const assert_error_schema_valid = (
	lookup: ReadonlyMap<string, RouteErrorMap>,
	route: AppSurfaceRoute,
	status: number,
	body: unknown
): void => {
	const key = format_route_key(route);
	const schema = get_route_error_schema(lookup, route, status);
	assert.ok(schema, `missing error schema for ${status} on ${key}`);
	const result = parse(schema, body);
	if (!result.ok) {
		throw new Error(
			`error schema mismatch for ${status} on ${key} (error ${JSON.stringify((body as { error?: unknown } | null)?.error)}): ${JSON.stringify(result.issues)}`
		);
	}
};

/**
 * Assert that an error response is one its route declares, by the rule the DEV
 * error check runs (`check_route_error`, which names what it accepts
 * undeclared).
 *
 * Passes unchecked: a status under 400, a response not labeled
 * `application/json`, and a body that doesn't parse as JSON.
 *
 * @param errors - the route's error map
 * @param jsonrpc - whether the route answers JSON-RPC envelopes (`RouteSpec.jsonrpc`)
 * @param response - the response, read through a clone
 * @param label - what names the request in a failure
 * @throws Error on a JSON error the route's map doesn't declare
 */
export const assert_error_response_declared = async (
	errors: RouteErrorMap,
	jsonrpc: boolean,
	response: Response,
	label: string
): Promise<void> => {
	if (!is_error_status(response.status)) return;
	if (!is_json_response(response)) return;
	let body: unknown;
	try {
		body = await response.clone().json();
	} catch {
		return;
	}
	const check = check_route_error(errors, response.status, body, jsonrpc);
	if (!check.ok) {
		throw new Error(
			`${format_route_error_check(check, response.status, label)}: ${JSON.stringify(
				check.kind === 'schema_mismatch' ? check.issues : body
			)}`
		);
	}
};

/**
 * Assert that every route under a path prefix runs exactly the expected
 * middleware, in order, less the layers that carve it out.
 *
 * A name is left out of a route's expected stack when a layer of that name
 * applies to the route's path but carves it out (`middleware_carves_out`), and no
 * other layer of the name runs on it. A carved-out route that still lists the name
 * fails.
 *
 * @param path_prefix - prefix to filter routes (e.g. `'/api/'`)
 * @param expected_middleware - the full middleware names in order
 * @throws AssertionError when no route is under `path_prefix`, or on the first
 *   route whose `applicable_middleware` differs from its expected stack
 */
export const assert_full_middleware_stack = (
	surface: AppSurface,
	path_prefix: string,
	expected_middleware: Array<string>
): void => {
	const routes = surface.routes.filter((r) => r.path.startsWith(path_prefix));
	assert.ok(routes.length > 0, `No routes found under ${path_prefix}`);
	const is_carved_out = (name: string, route_path: string): boolean => {
		const layers = surface.middleware.filter((m) => m.name === name);
		return (
			layers.some(
				(m) => middleware_applies(m.path, route_path) && middleware_carves_out(m, route_path)
			) && !layers.some((m) => middleware_spec_applies(m, route_path))
		);
	};
	for (const route of routes) {
		const carved = expected_middleware.filter((name) => is_carved_out(name, route.path));
		const expected = expected_middleware.filter((name) => !carved.includes(name));
		assert.deepStrictEqual(
			route.applicable_middleware,
			expected,
			`${route.method} ${route.path} has wrong middleware stack${
				carved.length > 0 ? ` (carved out of ${carved.join(', ')})` : ''
			}`
		);
	}
};
