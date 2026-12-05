/**
 * Shared scaffolding for the `role_grant_offer_actions.*.db.test.ts` suites.
 * Each suite runs on the single-driver `describe_db` (../auth_db_default.ts)
 * and needs the same `/api/rpc` mount with `create_role_grant_offer_actions`;
 * extracting it keeps the per-suite files focused on the assertions that
 * actually differ.
 *
 * RPC calls go through `rpc_call_for_spec` from
 * `#lib/testing/rpc_helpers.ts` — `params` is typed against `spec.input`
 * and the success `result` is validated against `spec.output`. Fall back
 * to the untyped `rpc_call` for adversarial tests that deliberately send
 * malformed params.
 *
 * Not itself a test file — no `.test.` infix means vitest does not pick
 * it up. Mirrors the pattern in ./notification_helpers.ts for the two
 * notification suites and ./admin_rpc_test_helpers.ts for the admin
 * RPC integration suites.
 *
 * @module
 */

import { create_role_snapshot_refusal_recorder } from '#lib/auth/role_snapshot_refused.ts';
import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import {
	create_role_grant_offer_actions,
	type RoleGrantOfferCreateAuthorize
} from '#lib/auth/role_grant_offer_actions.ts';
import { create_role_registry, type RoleRegistry } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { test_scope_kind } from './scope_kind_test_helpers.ts';
import { GRANT_PATH_ADMIN } from '#lib/auth/grant_path_schema.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { RouteSpec } from '#lib/http/route_spec.ts';
import type { RpcAction } from '#lib/actions/action_types.ts';

/** Shared cookie name for the role-grant-offer integration suites. */
export const session_cookie_name = '__Host-test_session';

/** The RPC mount path used across every role-grant-offer integration suite. */
export const RPC_PATH = '/api/rpc';

/**
 * Default `create_route_specs` — mounts the role-grant-offer RPC endpoint with
 * the server context's deps unchanged. Suites that need a custom `authorize`
 * callback or a `notification_sender` build their own factory inline.
 */
export const create_route_specs = (ctx: AppServerContext): Array<RouteSpec> => [
	...create_rpc_endpoint({
		notification_sender: ctx.deps.notification_sender,
		action_ip_rate_limiter: null,
		action_account_rate_limiter: null,
		action_mutation_rate_limiter: null,
		action_method_rate_limiters: new Map(),
		path: RPC_PATH,
		actions: create_role_grant_offer_actions(ctx.deps),
		log: ctx.deps.log,
		record_role_snapshot_refusal: create_role_snapshot_refusal_recorder(ctx.deps.audit)
	})
];

/** An admin-grantable app role — the shape a classroom- or space-scoped consumer declares. */
export const TEST_APP_ROLE = 'teacher';

/**
 * The scope kinds `TEST_APP_ROLE` applies at. Every scope of them exists
 * (`scope_exists_any`): the tests over this registry scope offers at fresh
 * uuids, and the scope rules have tests of their own.
 */
export const TEST_APP_SCOPE_KINDS = ['classroom', 'space'] as const;

/** A consumer registry with one admin-grantable app role (`TEST_APP_ROLE`), applying at `TEST_APP_SCOPE_KINDS`. */
export const app_roles: RoleRegistry = create_role_registry(
	[
		{
			name: TEST_APP_ROLE,
			grant_paths: [GRANT_PATH_ADMIN],
			applicable_scope_kinds: TEST_APP_SCOPE_KINDS
		}
	],
	{
		scope_kinds: create_scope_kind_registry({
			classroom: test_scope_kind,
			space: test_scope_kind
		})
	}
);

/**
 * An offer-create callback that admits everything — proves a refusal happens
 * in the spine, ahead of any consumer callback (the shape of a consumer
 * answering with a scope-blind role check).
 */
export const admit_all_authorize: RoleGrantOfferCreateAuthorize = () => true;

/**
 * `create_route_specs` over the `app_roles` registry, optionally with a
 * consumer `authorize` callback and `reauthorize` re-check.
 */
export const create_app_role_route_specs =
	(
		options: {
			authorize?: RoleGrantOfferCreateAuthorize;
			reauthorize?: RoleGrantOfferCreateAuthorize;
			/** The registry; default `app_roles`. */
			roles?: RoleRegistry;
			/** Actions mounted beside the offer surface on the same endpoint (default: none). */
			extra_actions?: (ctx: AppServerContext) => Array<RpcAction>;
		} = {}
	) =>
	(ctx: AppServerContext): Array<RouteSpec> => [
		...create_rpc_endpoint({
			record_role_snapshot_refusal: null,
			notification_sender: ctx.deps.notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map(),
			path: RPC_PATH,
			actions: create_role_grant_offer_actions(ctx.deps, {
				roles: options.roles ?? app_roles,
				authorize: options.authorize,
				reauthorize: options.reauthorize
			}).concat(options.extra_actions?.(ctx) ?? []),
			log: ctx.deps.log
		})
	];
