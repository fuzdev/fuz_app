import '../assert_dev_env.ts';

/**
 * Canonical no-domain spine surface — the standard fuz_app
 * auth/account/admin/audit surface with no consumer domain layer on top.
 *
 * `create_spine_surface_spec` is the declared surface the suites validate a
 * backend against, the Rust spine's included. It is built from
 * `create_spine_route_specs` and `spine_rpc_endpoints`. A live server mounts
 * more: `testing/cross_backend/full_spine_mount.ts` holds the RPC methods kept
 * off this surface.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { create_account_route_specs } from '../../auth/account_routes.ts';
import { SESSION_COOKIE_NAME } from '../../auth/session_cookie.ts';
import { create_audit_log_route_specs } from '../../auth/audit_log_routes.ts';
import { create_role_registry, type RoleRegistry } from '../../auth/role_schema.ts';
import { create_scope_kind_registry } from '../../auth/scope_kind_schema.ts';
import { create_cell_scope_kind } from '../../auth/grant_scope.ts';
import { GRANT_PATH_ADMIN, GRANT_PATH_SELF_SERVICE } from '../../auth/grant_path_schema.ts';
import { create_signup_route_specs } from '../../auth/signup_routes.ts';
import { create_standard_rpc_actions } from '../../auth/standard_rpc_actions.ts';
import { create_ready_route_spec, load_expected_schema } from '../../http/common_routes.ts';
import { prefix_route_specs, type RouteSpec } from '../../http/route_spec.ts';
import type { AppSurfaceSpec, RpcEndpointSpec } from '../../http/surface.ts';
import type { AppServerContext } from '../../server/app_server_context.ts';
import { create_test_app_surface_spec } from '../stubs.ts';

// Pure path / role / fixture-URL constants live on the hono-free
// `spine_surface_constants.ts` leaf so cross-process suite modules can import them
// without dragging this module's eager in-process route handlers. Import only the
// constants this module uses internally; callers that need a bare constant reach
// for the leaf.
import {
	SPINE_ACCOUNT_PATH_PREFIX,
	SPINE_CELL_EDITOR_ROLE,
	SPINE_EXPECTED_SCHEMA_URL,
	SPINE_PARTICIPANT_LEAD_ROLE,
	SPINE_PARTICIPANT_ROLE,
	SPINE_RPC_PATH,
	SPINE_SCOPE_KIND,
	SPINE_SELF_SERVICE_ROLE
} from './spine_surface_constants.ts';

/**
 * The spine's closed role registry: the builtins, `SPINE_CELL_EDITOR_ROLE`,
 * `SPINE_PARTICIPANT_ROLE`, `SPINE_PARTICIPANT_LEAD_ROLE` and
 * `SPINE_SELF_SERVICE_ROLE`.
 *
 * The two participant roles apply at `SPINE_SCOPE_KIND`, whose scopes are live
 * `space` cells, so a `space` cell's delete tears its scope down. The
 * self-service role is global only.
 *
 * Both the cell verbs' role check and the auth grant checks read this registry.
 * The Rust `testing_spine_stub`'s `RoleRegistry` must hold the same roles.
 */
export const spine_roles: RoleRegistry = create_role_registry(
	[
		{ name: SPINE_CELL_EDITOR_ROLE, grant_paths: [] },
		{
			name: SPINE_PARTICIPANT_ROLE,
			grant_paths: [GRANT_PATH_ADMIN],
			applicable_scope_kinds: [SPINE_SCOPE_KIND]
		},
		{
			name: SPINE_PARTICIPANT_LEAD_ROLE,
			grant_paths: [GRANT_PATH_ADMIN],
			applicable_scope_kinds: [SPINE_SCOPE_KIND],
			revoked_with: SPINE_PARTICIPANT_ROLE
		},
		// global-only (no scope kinds): the participation table's
		// `role_grant_scope_kind_not_applicable` row for a registered kind
		{ name: SPINE_SELF_SERVICE_ROLE, grant_paths: [GRANT_PATH_ADMIN, GRANT_PATH_SELF_SERVICE] }
	],
	{
		scope_kinds: create_scope_kind_registry({
			[SPINE_SCOPE_KIND]: create_cell_scope_kind(SPINE_SCOPE_KIND, {
				description: 'A space cell — the scope the spine suites grant participation at.'
			})
		})
	}
);

/**
 * The spine's declared RPC endpoint, over the server's `ctx.deps`:
 * `create_standard_rpc_actions` at `SPINE_RPC_PATH`.
 *
 * The `_testing_*` backdoors are left out on purpose, so they stay off the
 * declared surface. A test binary mounts them itself
 * (`testing/cross_backend/testing_reset_actions.ts`).
 */
export const spine_rpc_endpoints = (ctx: AppServerContext): Array<RpcEndpointSpec> => [
	{
		path: SPINE_RPC_PATH,
		actions: create_standard_rpc_actions(ctx.deps, {
			roles: spine_roles,
			login_account_rate_limiter: ctx.login_account_rate_limiter
		})
	}
];

/**
 * Account REST + signup route specs under `/api/account` (bootstrap
 * auto-mounted by the surface builder / `create_app_server`), plus the
 * audit-log SSE stream (`SPINE_SSE_PATH`) **only when `ctx.audit_sse` is
 * set**, as a server built with `audit_log_sse` sets it.
 * `create_spine_surface_spec` leaves it `null`, so the stream is off the
 * declared surface though both spine binaries serve it.
 *
 * The login rate limiters come from `ctx`. Signup has none, whatever `ctx`
 * carries, and neither has a denial delay.
 */
export const create_spine_route_specs = (ctx: AppServerContext): Array<RouteSpec> => [
	...prefix_route_specs(SPINE_ACCOUNT_PATH_PREFIX, [
		...create_account_route_specs(ctx.deps, {
			session_cookie_name: SESSION_COOKIE_NAME,
			// the server's own login limiters, so a binary that enables them is
			// throttled here
			login_ip_rate_limiter: ctx.login_ip_rate_limiter,
			login_account_rate_limiter: ctx.login_account_rate_limiter,
			login_success_rate_limiter: ctx.login_success_rate_limiter,
			login_fail_floor_ms: 0,
			bootstrap_status: ctx.bootstrap_status
		}),
		...create_signup_route_specs(ctx.deps, {
			session_cookie_name: SESSION_COOKIE_NAME,
			signup_ip_rate_limiter: null,
			signup_account_rate_limiter: null,
			// Disable the denial floor so the identity-parity suite's accepted
			// cases (valid username/email, no invite → 403 no-matching-invite)
			// don't each pay the 250ms timing floor. Mirrors `login_fail_floor_ms: 0`
			// above — the floor is a production timing-oracle defense, not
			// behavior any cross test asserts.
			signup_fail_floor_ms: 0
		})
	]),
	...(ctx.audit_sse
		? prefix_route_specs('/api/admin', create_audit_log_route_specs({ stream: ctx.audit_sse }))
		: [])
];

/**
 * The spine's `/ready` route spec, the column-presence deploy gate, over the
 * fixture at `SPINE_EXPECTED_SCHEMA_URL`. A server mounts it itself:
 * `create_spine_surface_spec` leaves it off the declared surface.
 */
export const create_spine_ready_route_spec = (log?: Logger): RouteSpec =>
	create_ready_route_spec({ expected: load_expected_schema(SPINE_EXPECTED_SCHEMA_URL), log });

/**
 * The `AppSurfaceSpec` for the standard spine surface — the wire-shape
 * source the cross-process round-trip + RPC-round-trip suites validate
 * against. `bootstrap: {mode: 'surface_only'}` mounts
 * `POST /api/account/bootstrap`'s shape to match the binary (which wires
 * bootstrap for real); the harness's `globalSetup` already consumed the
 * live bootstrap, so the cross-process round-trip validates the binary's
 * 403 `already_bootstrapped` against the route's declared error schema.
 */
export const create_spine_surface_spec = (): AppSurfaceSpec =>
	create_test_app_surface_spec({
		session_cookie_name: SESSION_COOKIE_NAME,
		create_route_specs: create_spine_route_specs,
		rpc_endpoints: spine_rpc_endpoints,
		bootstrap: { mode: 'surface_only' },
		// both spine binaries mount the daemon-token layer (each writes a static
		// token on disk); `GET /api/surface` stays off, the default on both
		daemon_token: true
	});
