import '../assert_dev_env.ts';

/**
 * The declared surface of a consumer served by the Rust spine, for its cross
 * suites — `create_rust_spine_consumer_surface_spec`.
 *
 * The usual Rust spine consumer server mounts the same spine routes whatever its
 * domain. This module builds that surface from the route shapes and the consumer's
 * action specs, so a consumer supplies only what is its own. A server that mounts
 * no signup router (a single-keeper daemon) is not this shape.
 *
 * No static import here reaches `hono`, an optional peer, so this module loads
 * without it. The account and signup routes come from their shapes, not from the
 * live route factories.
 *
 * Handlers are never run. The suites read each route's and action's method, path,
 * auth, and schemas, and live dispatch happens in the spawned binary.
 *
 * @module
 */

import type { ActionHandler, RpcAction } from '../../actions/action_types.ts';
import type { ActionSpecUnion, RequestResponseActionSpec } from '../../actions/action_spec.ts';
import { is_protocol_action_method } from '../../actions/action_codegen.ts';
import {
	account_status_route_shape,
	create_account_route_shapes
} from '../../auth/account_route_schema.ts';
import type { RoleRegistry } from '../../auth/role_schema.ts';
import { create_signup_route_shape } from '../../auth/signup_route_schema.ts';
import { create_standard_rpc_actions } from '../../auth/standard_rpc_actions.ts';
import { create_health_route_spec } from '../../http/common_routes.ts';
import { prefix_route_specs, type RouteSpec } from '../../http/route_spec.ts';
import type { AppSurfaceSpec, RpcEndpointSpec } from '../../http/surface.ts';
import type { AppServerContext } from '../../server/app_server_context.ts';
import { create_test_app_surface_spec, stub_route_spec } from '../stubs.ts';
import { SPINE_ACCOUNT_PATH_PREFIX, SPINE_RPC_PATH } from './spine_surface_constants.ts';

/**
 * The routes `fuz_auth::account_router` mounts, relative to `/api/account`. An
 * allowlist, so the suites never probe a route the TS spine gains ahead of the
 * Rust router: add its path once the router mounts it. A path with no fuz_app
 * route shape fails the surface build.
 */
export const ACCOUNT_ROUTER_PATHS = ['/status', '/login', '/logout', '/password'] as const;

/** Stands in for a domain action's handler, which is never run. */
const noop_action_handler = (async () => undefined) as unknown as ActionHandler;

export interface RustSpineConsumerRpcEndpointsOptions {
	/**
	 * The consumer's own action specs. The request-response specs that aren't
	 * protocol actions (`heartbeat`, `peer/ping`, …) go on the RPC endpoint, so a
	 * full registry like `all_action_specs` can be passed as it is.
	 */
	readonly domain_action_specs: ReadonlyArray<ActionSpecUnion>;
	/**
	 * Actions besides the standard set and the domain specs — opt-in families
	 * the consumer mounts (`create_actor_lookup_actions`,
	 * `create_self_service_role_actions`), built against the stub context.
	 */
	readonly extra_rpc_actions?: (ctx: AppServerContext) => Array<RpcAction>;
	/** The consumer's role registry, for the standard admin and role-grant-offer actions. */
	readonly roles?: RoleRegistry;
	/**
	 * Domain methods left off the declared surface, for ones the spec-derived
	 * suites can't drive, such as an input whose `check` the generic body
	 * generator can't satisfy. The backend still mounts them, and the id-access
	 * census checks one only when `live_rpc_endpoints` carries it.
	 */
	readonly exclude_methods?: ReadonlyArray<string>;
	/** The RPC endpoint's path. Default `SPINE_RPC_PATH`. */
	readonly rpc_path?: string;
}

export interface RustSpineConsumerSurfaceSpecOptions extends RustSpineConsumerRpcEndpointsOptions {
	readonly session_cookie_name: string;
	/**
	 * Whether the server mounts the spine's host gate
	 * (`fuz_http::StackOptions::host_gate`, on by default), declared as the
	 * `host` layer `create_test_app_surface_spec` lists.
	 *
	 * @default true
	 */
	readonly host_gate?: boolean;
}

/**
 * The RPC endpoints a Rust spine consumer mounts: the standard admin /
 * role-grant-offer / account actions, the extra families, then the domain
 * specs — what `create_rust_spine_consumer_surface_spec` declares, and what
 * `assert_rpc_surface_id_access_census` takes as `rpc_endpoints`.
 *
 * @throws Error when an `exclude_methods` entry names no domain spec
 */
export const create_rust_spine_consumer_rpc_endpoints = (
	options: RustSpineConsumerRpcEndpointsOptions
): ((ctx: AppServerContext) => Array<RpcEndpointSpec>) => {
	const {
		domain_action_specs,
		extra_rpc_actions,
		roles,
		exclude_methods = [],
		rpc_path = SPINE_RPC_PATH
	} = options;
	const excluded = new Set(exclude_methods);
	for (const method of excluded) {
		if (!domain_action_specs.some((spec) => spec.method === method)) {
			throw new Error(
				`create_rust_spine_consumer_rpc_endpoints: exclude_methods names '${method}', ` +
					'which is not among the domain action specs'
			);
		}
	}
	const domain_actions: Array<RpcAction> = domain_action_specs
		.filter((spec): spec is RequestResponseActionSpec => spec.kind === 'request_response')
		.filter((spec) => !is_protocol_action_method(spec.method) && !excluded.has(spec.method))
		.map((spec) => ({ spec, handler: noop_action_handler }));
	return (ctx) => [
		{
			path: rpc_path,
			actions: [
				...create_standard_rpc_actions(ctx.deps, {
					...(roles ? { roles } : {}),
					login_account_rate_limiter: ctx.login_account_rate_limiter
				}),
				...(extra_rpc_actions?.(ctx) ?? []),
				...domain_actions
			]
		}
	];
};

/**
 * The spine routes a Rust spine consumer serves outside the RPC endpoint, without
 * bootstrap, which `create_test_app_surface_spec` adds.
 */
const create_spine_consumer_route_specs = (ctx: AppServerContext): Array<RouteSpec> => {
	const shapes = [
		account_status_route_shape,
		...create_account_route_shapes({
			login_account_rate_limited: ctx.login_account_rate_limiter !== null
		})
	];
	const account_router_shapes = ACCOUNT_ROUTER_PATHS.map((path) => {
		const shape = shapes.find((candidate) => candidate.path === path);
		if (!shape) throw new Error(`fuz_app's account route shapes have no '${path}'`);
		return shape;
	});
	return [
		create_health_route_spec(),
		...prefix_route_specs(
			SPINE_ACCOUNT_PATH_PREFIX,
			[
				...account_router_shapes,
				create_signup_route_shape({
					signup_account_rate_limited: ctx.signup_account_rate_limiter !== null
				})
			].map((shape) => stub_route_spec(shape))
		)
	];
};

/**
 * Build the declared surface of a Rust spine consumer for its cross suites,
 * on `create_test_app_surface_spec`: the spine routes (health, the account
 * router's paths, signup, and bootstrap as a `surface_only` shape), the RPC
 * endpoint from `create_rust_spine_consumer_rpc_endpoints`, the daemon-token
 * layer every consumer test binary wires, and — unless `host_gate` is
 * `false` — the host gate's `host` layer.
 *
 * @returns the surface spec, for `describe_spine_cross_suites`'s `surface_source`
 * @throws Error when an account route shape the Rust router mounts is missing,
 *   or an `exclude_methods` entry names no domain spec
 */
export const create_rust_spine_consumer_surface_spec = (
	options: RustSpineConsumerSurfaceSpecOptions
): AppSurfaceSpec =>
	create_test_app_surface_spec({
		session_cookie_name: options.session_cookie_name,
		create_route_specs: create_spine_consumer_route_specs,
		rpc_endpoints: create_rust_spine_consumer_rpc_endpoints(options),
		// the binaries mount `bootstrap_router`; `surface_only` declares its shape
		bootstrap: { mode: 'surface_only' },
		// consumer test binaries wire a daemon-token state (production ones don't)
		daemon_token: true,
		host_gate: options.host_gate ?? true
	});
