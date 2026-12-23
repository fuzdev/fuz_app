import '../assert_dev_env.ts';

/**
 * The standard auth suites against a spawned backend: `describe_standard_integration_tests`,
 * and `describe_standard_admin_integration_tests` given a `RoleRegistry`.
 *
 * Every request they send goes through the fixture transports, and each test builds its own
 * fixture, so a harness can record a run at those transports. A suite that breaks either
 * rule belongs in `testing/cross_backend/standard.ts`.
 *
 * @module
 */

import type { RoleRegistry } from '../../auth/role_schema.ts';
import type { AppSurfaceSpec } from '../../http/surface.ts';
import { describe_standard_integration_tests } from '../integration.ts';
import { describe_standard_admin_integration_tests } from '../admin_integration.ts';
import type { RpcEndpointsSuiteOption } from '../rpc_helpers.ts';
import type { UncoveredEntry } from '../error_coverage.ts';
import type { BackendCapabilities } from './capabilities.ts';
import type { SetupTest } from './setup.ts';

export interface StandardAuthCrossTestOptions {
	setup_test: SetupTest;
	/** The backend's app surface, built in TS whatever the backend is written in. */
	surface_source: AppSurfaceSpec;
	/** The backend's capability flags, read by the integration suite's gated cases. */
	capabilities: BackendCapabilities;
	/** The session cookie's name, also used to resolve factory-form `rpc_endpoints` at setup. */
	session_cookie_name: string;
	/**
	 * RPC endpoint specs, for the account, admin and role-grant methods the suites call. The
	 * integration suite's signup invite cases skip when they lack `invite_create`.
	 */
	rpc_endpoints: RpcEndpointsSuiteOption;
	/** The backend's role registry (`create_role_registry`). Omitted, the admin suite isn't run. */
	roles?: RoleRegistry;
	/**
	 * Path prefix the admin REST routes are mounted at, for the admin suite.
	 *
	 * @default '/api/admin'
	 */
	admin_prefix?: string;
	/**
	 * The least share of its routes' declared error paths the integration suite must observe
	 * (`StandardIntegrationTestOptions.error_coverage_min`). `0` skips the assertion.
	 *
	 * @default DEFAULT_INTEGRATION_ERROR_COVERAGE
	 */
	error_coverage_min?: number;
	/**
	 * Called after the integration suite's tests with the declared error paths they
	 * never observed (`StandardIntegrationTestOptions.check_uncovered_errors`).
	 */
	check_uncovered_errors?: (uncovered: Array<UncoveredEntry>) => void;
}

/**
 * Run the standard integration suite against a spawned backend, and the admin one when
 * `roles` is given. `describe_standard_cross_tests` runs the rest of the standard suites.
 */
export const describe_standard_auth_cross_tests = (options: StandardAuthCrossTestOptions): void => {
	describe_standard_integration_tests({
		setup_test: options.setup_test,
		surface_source: options.surface_source,
		capabilities: options.capabilities,
		session_cookie_name: options.session_cookie_name,
		rpc_endpoints: options.rpc_endpoints,
		error_coverage_min: options.error_coverage_min,
		check_uncovered_errors: options.check_uncovered_errors
	});
	if (options.roles) {
		describe_standard_admin_integration_tests({
			setup_test: options.setup_test,
			surface_source: options.surface_source,
			session_cookie_name: options.session_cookie_name,
			roles: options.roles,
			rpc_endpoints: options.rpc_endpoints,
			admin_prefix: options.admin_prefix
		});
	}
};
