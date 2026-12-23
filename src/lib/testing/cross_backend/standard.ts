import '../assert_dev_env.ts';

/**
 * The standard suites, run against a spawned backend, that break one of the two rules of
 * `testing/cross_backend/standard_auth.ts`: each test builds its own fixture, and sends only
 * through the fixture's transports.
 * `describe_middleware_gate_tests` writes raw request heads to the backend's socket.
 * `describe_round_trip_validation`, `describe_rpc_round_trip_tests` and
 * `describe_data_exposure_tests` build a fixture in `beforeAll` that their tests share.
 *
 * @module
 */

import type { AppSurfaceSpec } from '../../http/surface.ts';
import { describe_middleware_gate_tests } from '../middleware_gate_probes.ts';
import { describe_round_trip_validation } from '../round_trip.ts';
import { describe_rpc_round_trip_tests, type RpcSuccessFixtures } from '../rpc_round_trip.ts';
import { describe_data_exposure_tests } from '../data_exposure.ts';
import type { RpcEndpointsSuiteOption } from '../rpc_helpers.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import type { RouteParamValues } from '../schema_generators.ts';

export interface StandardCrossTestOptions {
	setup_test: SetupTest;
	/** The backend's app surface, built in TS whatever the backend is written in. */
	surface_source: AppSurfaceSpec;
	/** The session cookie's name, to resolve factory-form `rpc_endpoints` at setup. */
	session_cookie_name: string;
	/** RPC endpoint specs. The RPC round trip drives each method on them that `surface_source` also lists. */
	rpc_endpoints: RpcEndpointsSuiteOption;
	/** The spawned backend's base URL, whose socket the middleware-gate probes write to. */
	base_url: string;
	/**
	 * The backend's request-body cap in bytes, on every route but the RPC endpoint
	 * (`MiddlewareGateTestOptions.max_body_bytes`).
	 *
	 * @default SPINE_BODY_LIMIT_DEFAULT_BYTES
	 */
	max_body_bytes?: number;
	/**
	 * The backend's request-body cap on the RPC endpoint, in bytes
	 * (`MiddlewareGateTestOptions.rpc_max_body_bytes`).
	 *
	 * @default max_body_bytes
	 */
	rpc_max_body_bytes?: number;
	/**
	 * `describe_round_trip_validation`'s `skip_routes` (`'METHOD /path'` keys), for REST routes
	 * whose responses aren't JSON with an output schema, such as a git smart-HTTP route's.
	 */
	round_trip_skip_routes?: Array<string>;
	/**
	 * `describe_data_exposure_tests`' `skip_routes`: `'METHOD /path'` for a route,
	 * `'/path method_name'` for an RPC or WS method's output, and `'/path method_name params'`
	 * for params the server pushes over WS.
	 */
	data_exposure_skip_routes?: Array<string>;
	/**
	 * The `param_values` of `describe_round_trip_validation` and `describe_data_exposure_tests`
	 * (`'METHOD /path'` → param name → value), for a `{re}` param whose pattern refuses the
	 * generated value.
	 */
	param_values?: RouteParamValues;
	/**
	 * `describe_rpc_round_trip_tests`' `success_fixtures` (method name → async params factory),
	 * for a method whose generated ids name no row. The fixture's call must succeed, where a
	 * generated one may answer an error (`RpcRoundTripTestOptions.success_fixtures`).
	 */
	rpc_success_fixtures?: RpcSuccessFixtures;
	/**
	 * `describe_rpc_round_trip_tests`' `input_overrides` (method name → params), for a method
	 * whose generated params can't reach its handler. The response is held to the same rules as
	 * a generated one's.
	 */
	rpc_input_overrides?: Map<string, Record<string, unknown>>;
	/**
	 * `describe_round_trip_validation`'s `success_fixtures` (`'METHOD /path'` → async
	 * `{url?, body?}` factory), for a REST route that needs an existing row. The response must
	 * be a 2xx (`RoundTripTestOptions.success_fixtures`).
	 */
	rest_success_fixtures?: Map<
		string,
		(fixture: TestFixture) => Promise<{ url?: string; body?: Record<string, unknown> }>
	>;
}

/**
 * Run the middleware-gate, round-trip, RPC round-trip and data-exposure suites against a
 * spawned backend. `describe_standard_auth_cross_tests` runs the rest of the standard suites.
 */
export const describe_standard_cross_tests = (options: StandardCrossTestOptions): void => {
	describe_middleware_gate_tests({
		setup_test: options.setup_test,
		surface_source: options.surface_source,
		session_cookie_name: options.session_cookie_name,
		rpc_endpoints: options.rpc_endpoints,
		base_url: options.base_url,
		max_body_bytes: options.max_body_bytes,
		rpc_max_body_bytes: options.rpc_max_body_bytes
	});
	describe_round_trip_validation({
		setup_test: options.setup_test,
		surface_source: options.surface_source,
		skip_routes: options.round_trip_skip_routes,
		success_fixtures: options.rest_success_fixtures,
		param_values: options.param_values
	});
	describe_rpc_round_trip_tests({
		setup_test: options.setup_test,
		surface_source: options.surface_source,
		session_cookie_name: options.session_cookie_name,
		rpc_endpoints: options.rpc_endpoints,
		input_overrides: options.rpc_input_overrides,
		success_fixtures: options.rpc_success_fixtures
	});
	describe_data_exposure_tests({
		setup_test: options.setup_test,
		surface_source: options.surface_source,
		skip_routes: options.data_exposure_skip_routes,
		param_values: options.param_values
	});
};
