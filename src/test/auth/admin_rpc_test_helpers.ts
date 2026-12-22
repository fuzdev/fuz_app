/**
 * Shared scaffolding for admin-RPC integration suites that follow the
 * single-driver `describe_db` (../auth_db_default.ts) + single `/api/rpc`
 * mount pattern —
 * `admin_actions.failure_audit.db.test.ts`, `invite_actions.db.test.ts`,
 * and `app_settings_actions.db.test.ts`.
 *
 * Not itself a test file — no `.test.` infix means vitest does not pick it
 * up. Mirrors the pattern in ./role_grant_offer_test_helpers.ts and
 * ./notification_helpers.ts.
 *
 * A file that doesn't fit this pattern (and should not be migrated):
 *
 * - `audit_log_completeness.db.test.ts` — uses the project `db_factories`
 *   from ../db_fixture.ts and composes multiple action factories
 *   (role-grant-offer + admin + account) alongside REST account/signup/audit
 *   routes; fundamentally different shape.
 *
 * @module
 */

import { create_admin_actions } from '#lib/auth/admin_actions.ts';
import type { CreateTestAppOptions } from '#lib/testing/test_app.ts';

/** Shared cookie name for the admin-RPC integration suites. */
export const session_cookie_name = '__Host-test_session';

/** The RPC mount path used across every admin-RPC integration suite. */
export const RPC_PATH = '/api/rpc';

/**
 * `create_test_app` options mounting the admin actions at `RPC_PATH`. A suite
 * needing REST routes beside them overrides `create_route_specs`.
 */
export const admin_test_app_options: CreateTestAppOptions = {
	session_cookie_name,
	create_route_specs: () => [],
	rpc_endpoints: (ctx) => [
		{
			path: RPC_PATH,
			actions: create_admin_actions(ctx.deps, {
				login_account_rate_limiter: ctx.login_account_rate_limiter
			})
		}
	]
};
