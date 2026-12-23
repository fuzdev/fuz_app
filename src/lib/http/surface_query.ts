/**
 * Pure queries over `AppSurface` data. The filters and `surface_auth_summary` read
 * `surface.routes` alone. An RPC endpoint's routes are public there, whatever auth
 * its methods declare, and a WebSocket endpoint has none.
 *
 * @module
 */

import type { AppSurface, AppSurfaceEvent, AppSurfaceRoute } from './surface.ts';
import {
	type RouteAuth,
	is_credential_gated_auth,
	is_keeper_auth,
	is_plain_authenticated_auth,
	is_public_auth,
	is_role_auth
} from './auth_shape.ts';

/** Every route that isn't public (`is_public_auth`), an optional-auth one included. */
export const filter_protected_routes = (surface: AppSurface): Array<AppSurfaceRoute> =>
	surface.routes.filter((r) => !is_public_auth(r.auth));

/** Every route whose `account` and `actor` are both `none` (`is_public_auth`). */
export const filter_public_routes = (surface: AppSurface): Array<AppSurfaceRoute> =>
	surface.routes.filter((r) => is_public_auth(r.auth));

/** Filter all role-guarded routes (any role declared on `auth.roles`). */
export const filter_role_routes = (surface: AppSurface): Array<AppSurfaceRoute> =>
	surface.routes.filter((r) => is_role_auth(r.auth));

/** Every route whose credential gate admits `daemon_token`, alone or beside other types (`is_keeper_auth`). */
export const filter_keeper_routes = (surface: AppSurface): Array<AppSurfaceRoute> =>
	surface.routes.filter((r) => is_keeper_auth(r.auth));

/**
 * Every route gated to a credential channel (any non-empty
 * `auth.credential_types`), whichever channel that is. The routes of
 * `filter_keeper_routes` are among them.
 */
export const filter_credential_gated_routes = (surface: AppSurface): Array<AppSurfaceRoute> =>
	surface.routes.filter((r) => is_credential_gated_auth(r.auth));

/**
 * What `surface_auth_summary` counts a route under. `names` are the roles or the
 * credential types the route's gate admits.
 */
type RouteAuthBucket =
	| { kind: 'none' | 'keeper' | 'authenticated' | 'optional' | 'other' }
	| { kind: 'role' | 'credential'; names: ReadonlyArray<string> };

/**
 * The bucket of a route's auth, by the first check that fits.
 *
 * Keeper is tested before the role gate and any other credential gate after it.
 * A `daemon_token` gate marks an authority level, so it names the route, while
 * another credential gate restricts the channel of whatever authority the route
 * already declares.
 */
const categorize_route_auth = (auth: RouteAuth): RouteAuthBucket => {
	if (is_public_auth(auth)) return { kind: 'none' };
	if (is_keeper_auth(auth)) return { kind: 'keeper' };
	if (is_role_auth(auth)) return { kind: 'role', names: auth.roles! };
	if (is_credential_gated_auth(auth)) return { kind: 'credential', names: auth.credential_types! };
	if (is_plain_authenticated_auth(auth)) return { kind: 'authenticated' };
	if (auth.account === 'optional' || auth.actor === 'optional') return { kind: 'optional' };
	return { kind: 'other' };
};

/** Filter routes that have a non-null input schema. */
export const filter_routes_with_input = (surface: AppSurface): Array<AppSurfaceRoute> =>
	surface.routes.filter((r) => r.input_schema !== null);

/** Filter routes that have a non-null params schema. */
export const filter_routes_with_params = (surface: AppSurface): Array<AppSurfaceRoute> =>
	surface.routes.filter((r) => r.params_schema !== null);

/** Filter routes that have a non-null query schema. */
export const filter_routes_with_query = (surface: AppSurface): Array<AppSurfaceRoute> =>
	surface.routes.filter((r) => r.query_schema !== null);

/**
 * Format a route as `'METHOD /path'` (e.g. `'GET /health'`): a surface route or
 * a route spec, its path the template. The key of a route in a map of route
 * error maps (`resolve_app_route_error_maps`).
 */
export const format_route_key = (route: {
	readonly method: string;
	readonly path: string;
}): string => `${route.method} ${route.path}`;

/**
 * The top-level property names of an event's params, in declaration order, read
 * from the JSON Schema's `properties`. `[]` for a params schema without them, such
 * as a primitive, an array, or a union.
 */
export const surface_event_param_names = (event: AppSurfaceEvent): Array<string> => {
	const schema = event.params_schema;
	if (typeof schema !== 'object' || schema === null || !('properties' in schema)) return [];
	const { properties } = schema;
	if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
		return [];
	}
	return Object.keys(properties);
};

/**
 * Count the surface's routes by auth, each under the first of these that fits:
 *
 * - `none`: public (`is_public_auth`)
 * - `keeper`: a credential gate that admits `daemon_token`, alone or beside other types
 * - `role`: a role gate, counted under every role it names
 * - `credential`: any other credential gate, counted under every type it admits
 * - `authenticated`: requires an account, with neither gate
 * - `optional`: either axis is `'optional'`
 * - `other`: `actor: 'required'` with `account: 'none'`, which registration refuses
 */
export const surface_auth_summary = (
	surface: AppSurface
): {
	none: number;
	authenticated: number;
	optional: number;
	role: Map<string, number>;
	credential: Map<string, number>;
	keeper: number;
	other: number;
} => {
	let none = 0;
	let authenticated = 0;
	let optional = 0;
	const role: Map<string, number> = new Map();
	const credential: Map<string, number> = new Map();
	let keeper = 0;
	let other = 0;

	for (const r of surface.routes) {
		const bucket = categorize_route_auth(r.auth);
		switch (bucket.kind) {
			case 'none':
				none++;
				break;
			case 'keeper':
				keeper++;
				break;
			case 'authenticated':
				authenticated++;
				break;
			case 'optional':
				optional++;
				break;
			case 'other':
				other++;
				break;
			case 'role':
				for (const name of bucket.names) role.set(name, (role.get(name) ?? 0) + 1);
				break;
			case 'credential':
				for (const name of bucket.names) credential.set(name, (credential.get(name) ?? 0) + 1);
				break;
		}
	}

	return { none, authenticated, optional, role, credential, keeper, other };
};
