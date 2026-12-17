/**
 * Shared in-process wiring for the cell cross-backend parity legs
 * (`cell_crud_parity.db.test.ts` + `cell_relations_parity.db.test.ts`).
 *
 * Mounts the **full** cell RPC surface (CRUD + grant + field + item + audit)
 * on the spine RPC path — matching what the TS spine binary and the Rust
 * `testing_spine_stub` mount — and threads `cell_audit_events` through the
 * audit factory so the cell handlers' `deps.audit.emit(...)` calls validate
 * instead of tripping the unknown-event drift counter. Cells stay off the
 * declared surface; the dedicated cross suites are their sole validators.
 *
 * Not itself a test file — no `.test.` infix, so vitest skips it.
 *
 * @module
 */

import { SESSION_COOKIE_NAME } from '#lib/auth/session_cookie.ts';
import { create_standard_rpc_actions } from '#lib/auth/standard_rpc_actions.ts';
import { create_all_cell_actions } from '#lib/auth/all_cell_actions.ts';
import { create_testing_drain_effects_action } from '#lib/testing/cross_backend/testing_reset_actions.ts';
import { cell_audit_events } from '#lib/auth/cell_audit_events.ts';
import { create_audit_emitter } from '#lib/auth/audit_emitter.ts';
import { create_audit_log_config } from '#lib/auth/audit_log_schema.ts';
import { CELL_MIGRATION_NS } from '#lib/db/cell_ddl.ts';
import { spine_roles } from '#lib/testing/cross_backend/default_spine_surface.ts';
import { SPINE_RPC_PATH } from '#lib/testing/cross_backend/spine_surface_constants.ts';
import { default_in_process_setup } from '#lib/testing/cross_backend/in_process_setup.ts';
import type { ExtraAccountSpec, SetupTest } from '#lib/testing/cross_backend/setup.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { AuditFactory } from '#lib/server/app_backend.ts';
import type { RpcEndpointSpec } from '#lib/http/surface.ts';
import type { CellContributionAuthorize } from '#lib/auth/cell_contribution_authorize.ts';
import { test_cell_gated_create_authorize } from '#lib/testing/cross_backend/test_cell_gated_create_authorize.ts';

/**
 * The full cell RPC surface mounted on the spine RPC path, alongside the
 * standard spine surface + the `_testing_drain_effects` barrier — matching
 * what the TS spine binary and the Rust `testing_spine_stub` mount, so the
 * shared suite body can reach `audit_log_list` (the clone no-count-leak
 * check) and the drain barrier in-process exactly as it does cross-process.
 *
 * `authorize_contribution` is the cell layer's contribution authorizer: none
 * by default, as a consumer's backend without one; the reference spines'
 * `test_cell_gated_create_authorize` for a leg declaring `cell_gated_create`
 * (`cell_gated_parity_rpc_endpoints`).
 */
export const create_cell_parity_rpc_endpoints =
	(authorize_contribution?: CellContributionAuthorize) =>
	(ctx: AppServerContext): Array<RpcEndpointSpec> => [
		{
			path: SPINE_RPC_PATH,
			actions: [
				// `spine_roles` carries the `cell_editor` app role so the
				// role-shaped-grant parity suite's role-validity gate admits it and
				// rejects unregistered roles — matching the spine binary + Rust stub.
				...create_standard_rpc_actions(ctx.deps, {
					login_account_rate_limiter: null,
					roles: spine_roles
				}),
				...create_all_cell_actions({ ...ctx.deps, authorize_contribution }, { roles: spine_roles }),
				// `_testing_drain_effects` so the shared suite can call the audit
				// barrier in-process too — over the tracked emitter below
				create_testing_drain_effects_action(ctx.deps)
			]
		}
	];

/** The cell parity mount with no contribution authorizer. */
export const cell_parity_rpc_endpoints = create_cell_parity_rpc_endpoints();

/**
 * The cell parity mount with the reference spines' test contribution
 * authorizer, for an in-process leg of the cases gated on `cell_gated_create`.
 */
export const cell_gated_parity_rpc_endpoints = create_cell_parity_rpc_endpoints(
	test_cell_gated_create_authorize
);

/**
 * Audit factory registering the cell event types so cell emits validate.
 */
const cell_parity_audit_factory: AuditFactory = ({ db, log }) =>
	create_audit_emitter({
		db,
		log,
		audit_log_config: create_audit_log_config({ extra_events: cell_audit_events })
	});

/**
 * `default_in_process_setup` configured with the full cell surface, the
 * keeper holding `[ROLE_KEEPER, ROLE_ADMIN]` (admin-reach + admin-only-path
 * cases), the `fuz_cell` migration namespace, and the cell audit factory.
 *
 * `extra_accounts` seeds bootstrap-cradle secondaries (e.g. a `cell_editor`
 * holder for the role-shaped-grant parity suite, whose role has no grant
 * path and so can't be offered). `rpc_endpoints` replaces the mount, for a
 * leg that needs more than the cell surface beside it.
 */
export const create_cell_parity_setup = (
	extra_accounts: ReadonlyArray<ExtraAccountSpec> = [],
	rpc_endpoints: (ctx: AppServerContext) => Array<RpcEndpointSpec> = cell_parity_rpc_endpoints
): SetupTest =>
	default_in_process_setup({
		session_cookie_name: SESSION_COOKIE_NAME,
		create_route_specs: () => [],
		rpc_endpoints,
		migration_namespaces: [CELL_MIGRATION_NS],
		audit_factory: cell_parity_audit_factory,
		extra_accounts,
		reject_unknown_audit_metadata_keys: true
	});
