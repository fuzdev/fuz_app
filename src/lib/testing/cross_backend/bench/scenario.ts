import '../../assert_dev_env.ts';

import { rpc_call } from '../../rpc_helpers.ts';
import type { FetchTransport } from '../../transports/fetch_transport.ts';
import type { BackendCapabilities } from '../capabilities.ts';

/**
 * What `run_cross_impl_bench` times: the `BenchScenario` type, and a starter set.
 *
 * @module
 */

/** What a `BenchScenario.run` sends its requests with, for one backend. */
export interface BenchScenarioContext {
	/** Transport that authenticates as the bootstrapped keeper, by its session cookie. */
	readonly transport: FetchTransport;
	/** RPC endpoint path, e.g. `'/api/rpc'`. */
	readonly rpc_path: string;
	/** Declared capabilities of the backend this context targets. */
	readonly capabilities: BackendCapabilities;
}

/**
 * One benchmarkable wire scenario.
 *
 * It should be idempotent, since it runs many times against one bootstrapped
 * backend with no `_testing_reset` between iterations, which would dominate the
 * timing. Prefer reads; a mutating scenario must not accumulate unbounded state.
 */
export interface BenchScenario {
	/** Scenario name, unique in a run, since the reports group results by it. */
	readonly name: string;
	/**
	 * Optional capability gate — return `false` to skip this scenario on a
	 * backend that can't serve it (e.g. a WS scenario needs `capabilities.ws`).
	 */
	readonly requires?: (capabilities: BackendCapabilities) => boolean;
	/**
	 * The timed body: one round trip, or a small fixed sequence. It must throw on a
	 * non-success response, or the error path is timed as a success. A throw ends
	 * the whole `run_cross_impl_bench` call.
	 */
	readonly run: (ctx: BenchScenarioContext) => Promise<void>;
}

/** Fire one authed JSON-RPC call; throw on a non-success envelope. */
const rpc_scenario =
	(method: string, params?: unknown) =>
	async (ctx: BenchScenarioContext): Promise<void> => {
		const result = await rpc_call({ app: ctx.transport, path: ctx.rpc_path, method, params });
		if (!result.ok) {
			throw new Error(
				`bench scenario '${method}' failed: ${result.error.code} ${result.error.message}`
			);
		}
	};

/**
 * Starter cross-impl scenarios, for a backend that mounts the standard RPC
 * actions. All are reads.
 *
 * - `account_verify` — dispatch and auth, with one account read.
 * - `account_session_find` — an authed DB read.
 * - `audit_log_find` — an admin paginated read (the keeper holds `ROLE_ADMIN`).
 *
 * `login` is left out: the test binaries use a fast Argon2 hasher, so it would
 * measure dispatch rather than real Argon2 cost.
 */
export const default_bench_scenarios: ReadonlyArray<BenchScenario> = [
	{ name: 'account_verify', run: rpc_scenario('account_verify') },
	{ name: 'account_session_find', run: rpc_scenario('account_session_find') },
	{ name: 'audit_log_find', run: rpc_scenario('audit_log_find', { limit: 20 }) }
];
