/**
 * What each committed surface snapshot in `fixtures/surface/` holds: a domain
 * of the spine, as the attack surface writes it. `surface_snapshots.gen.json.ts`
 * writes the files and `surface_snapshots.test.ts` compares them with the live
 * surface. `surface_access.test.ts` states each entry's gates by hand.
 *
 * The genfile runs in gro's box, so nothing imported here may reach a `node:`
 * module: `surface_test_helpers.ts` has the readers of the files, and builds the
 * one snapshot of routes whose modules import one, `common_routes`.
 *
 * @module
 */

import { all_account_action_specs } from '#lib/auth/account_action_specs.ts';
import {
	account_status_route_shape,
	create_account_route_shapes
} from '#lib/auth/account_route_schema.ts';
import { all_actor_lookup_action_specs } from '#lib/auth/actor_lookup_action_specs.ts';
import { all_actor_search_action_specs } from '#lib/auth/actor_search_action_specs.ts';
import { all_admin_action_specs } from '#lib/auth/admin_action_specs.ts';
import { create_audit_log_route_shape } from '#lib/auth/audit_log_route_schema.ts';
import { bootstrap_route_shape } from '#lib/auth/bootstrap_route_schema.ts';
import { all_role_grant_offer_action_specs } from '#lib/auth/role_grant_offer_action_specs.ts';
import { role_grant_offer_notification_event_specs } from '#lib/auth/role_grant_offer_notifications.ts';
import { all_self_service_role_action_specs } from '#lib/auth/self_service_role_action_specs.ts';
import { create_signup_route_shape } from '#lib/auth/signup_route_schema.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { create_db_route_specs } from '#lib/http/db_routes.ts';
import type { RouteSpec } from '#lib/http/route_spec.ts';
import {
	generate_app_surface,
	type AppSurfaceDiagnostic,
	type AppSurfaceEvent,
	type AppSurfaceRoute,
	type AppSurfaceRpcMethod
} from '#lib/http/surface.ts';
import type { EventSpec } from '#lib/realtime/sse.ts';
import { create_surface_route_spec } from '#lib/server/surface_route.ts';
import { stub_route_spec } from '#lib/testing/stubs.ts';

/** The specs of one snapshot: a domain's actions and the events it pushes, or its routes. */
export interface SurfaceSnapshotSource {
	actions?: ReadonlyArray<RequestResponseActionSpec>;
	events?: ReadonlyArray<EventSpec>;
	routes?: ReadonlyArray<RouteSpec>;
}

/** One snapshot file. A key its domain has nothing for is absent. */
export interface SurfaceSnapshot {
	/** The RPC entry of each action. Its WebSocket entry is the same with a `kind`, so it isn't written. */
	methods?: Array<AppSurfaceRpcMethod>;
	events?: Array<AppSurfaceEvent>;
	/** The routes at their unprefixed paths, under no middleware. */
	routes?: Array<AppSurfaceRoute>;
	diagnostics: Array<AppSurfaceDiagnostic>;
}

/** The endpoint path the snapshots' method diagnostics name. */
export const SNAPSHOT_RPC_PATH = '/api/rpc';

/** The specs of each snapshot, by the name of its file. */
export const SURFACE_SNAPSHOT_SOURCES = {
	account: { actions: all_account_action_specs },
	admin: { actions: all_admin_action_specs },
	role_grant_offer: {
		actions: all_role_grant_offer_action_specs,
		events: role_grant_offer_notification_event_specs
	},
	self_service_role: { actions: all_self_service_role_action_specs },
	actor_lookup: { actions: all_actor_lookup_action_specs },
	actor_search: { actions: all_actor_search_action_specs },
	account_routes: {
		routes: [
			...create_account_route_shapes({ login_account_rate_limited: true }),
			account_status_route_shape,
			create_signup_route_shape({ signup_account_rate_limited: true }),
			bootstrap_route_shape
		].map((shape) => stub_route_spec(shape))
	},
	admin_routes: {
		routes: [
			create_surface_route_spec({
				surface: generate_app_surface({ route_specs: [], middleware_specs: [] })
			}),
			stub_route_spec(create_audit_log_route_shape())
		]
	},
	db_routes: {
		routes: create_db_route_specs(
			{ audit: { emit: async () => {} } },
			{ db_type: 'pglet-memory', db_name: 'test', browsable_tables: [] }
		)
	}
} satisfies Record<string, SurfaceSnapshotSource>;

/** A snapshot's name, its file's without `.json`. */
export type SurfaceSnapshotName = keyof typeof SURFACE_SNAPSHOT_SOURCES;

/** Every snapshot's name. */
export const SURFACE_SNAPSHOT_NAMES = Object.keys(
	SURFACE_SNAPSHOT_SOURCES
) as ReadonlyArray<SurfaceSnapshotName>;

/** A snapshot's specs, every kind of them optional. */
export const surface_snapshot_source = (name: SurfaceSnapshotName): SurfaceSnapshotSource =>
	SURFACE_SNAPSHOT_SOURCES[name];

/** Builds a snapshot from live specs. */
export const build_surface_snapshot = ({
	actions,
	events,
	routes
}: SurfaceSnapshotSource): SurfaceSnapshot => {
	const surface = generate_app_surface({
		route_specs: routes ? [...routes] : [],
		middleware_specs: [],
		rpc_endpoints: actions && [
			{
				path: SNAPSHOT_RPC_PATH,
				actions: actions.map((spec) => ({ spec, handler: () => null }))
			}
		],
		event_specs: events && [...events]
	});
	return {
		...(actions && { methods: surface.rpc_endpoints[0]!.methods }),
		...(events && { events: surface.events }),
		...(routes && { routes: surface.routes }),
		diagnostics: surface.diagnostics
	};
};
