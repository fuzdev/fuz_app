import './assert_dev_env.ts';

/**
 * Fully assembled Hono test app for integration tests.
 *
 * `create_test_app` builds one. For the backend alone, without vitest, use
 * `create_test_app_server` (`testing/app_server.ts`).
 *
 * @module
 */

import type { Hono } from 'hono';
import { onTestFinished, TestRunner } from 'vitest';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { TokenScope } from '../auth/token_scope.ts';
import { DEFAULT_TEST_PASSWORD } from './test_credentials.ts';
import {
	create_app_server,
	type AppServer,
	type AppServerOptions,
	type BootstrapServerOptions
} from '../server/app_server.ts';
import { shutdown_gave_up, type ShutdownDrainGivenUp } from '../server/shutdown_drain.ts';
import type { AppServerContext } from '../server/app_server_context.ts';
import type { AppSurface, AppSurfaceSpec } from '../http/surface.ts';
import type { RouteSpec } from '../http/route_spec.ts';
import { DAEMON_TOKEN_HEADER, type DaemonTokenState } from '../auth/daemon_token.ts';
import { generate_daemon_token } from './daemon_token_file.ts';
import type { RpcEndpointsSuiteOption } from './rpc_helpers.ts';
import { create_test_request_headers } from './test_origin.ts';
import {
	create_loopback_app_server_options,
	create_test_account_with_credentials,
	create_test_app_server,
	stub_password_deps,
	type TestAppServer,
	type TestAppServerOptions
} from './app_server.ts';
import { close_after_error } from './close_after_error.ts';
import {
	announce_db_invariant_exclusions,
	assert_db_invariants,
	note_app_checks_db_invariants
} from './db_invariants.ts';
import { assert_no_audit_drift, reset_audit_drift_counters } from './audit_drift_guard.ts';
import type { DbInvariantExclusions } from './db_invariant_queries.ts';

export interface CreateTestAppOptions extends TestAppServerOptions {
	/** The session cookie's name the assembled server reads and sets. */
	session_cookie_name: string;
	create_route_specs: (context: AppServerContext) => Array<RouteSpec>;
	/**
	 * RPC endpoints to mount, or a factory called with the assembled context, for
	 * action handlers that close over `ctx.deps`.
	 */
	rpc_endpoints?: RpcEndpointsSuiteOption;
	/** As `AppServerOptions.bootstrap`. No bootstrap route is mounted when omitted. */
	bootstrap?: BootstrapServerOptions;
	/** Options for `create_app_server`, over the test defaults (`create_test_app`). */
	app_options?: SuiteAppOptions;
	/**
	 * Database invariants left unchecked on this app's database, each with the
	 * reason the test's state is deliberate — rows written by hand without the
	 * cascade production runs.
	 * Never exclude a state a production path produces: that is a bug.
	 * Validated on every call; logged once per distinct set.
	 */
	exclude_db_invariants?: DbInvariantExclusions;
}

/**
 * The `app_options` of `create_test_app`, which takes the omitted fields as options
 * of its own, except `backend`, which it builds.
 */
export type SuiteAppOptions = Partial<
	Omit<
		AppServerOptions,
		'backend' | 'session_cookie_name' | 'create_route_specs' | 'rpc_endpoints' | 'bootstrap'
	>
>;

export interface TestAccount {
	account: { id: Uuid; username: string };
	actor: { id: Uuid };
	/** Signed session cookie value. */
	session_cookie: string;
	/** Raw API token for Bearer auth. */
	api_token: string;
	/** Build request headers with this account's session cookie, sent from `TEST_ORIGIN`. */
	create_session_headers: (extra?: Record<string, string>) => Record<string, string>;
	/**
	 * Build request headers with this account's Bearer token and no `Origin`. An
	 * `origin` or `referer` in `extra` makes the request anonymous, since the server
	 * discards a bearer token beside either.
	 */
	create_bearer_headers: (extra?: Record<string, string>) => Record<string, string>;
}

/**
 * An account `TestApp.create_account` made, with its API token's row id, which the
 * cross-process fixtures don't carry.
 */
export interface TestAppAccount extends TestAccount {
	/** The API token's row id (`api_token.id`). */
	api_token_id: string;
}

/**
 * Options of `TestApp.create_account`. All but `api_token_scope` match the
 * cross-process `CreateTestAccountOptions` in `testing/cross_backend/setup.ts`,
 * which can't be imported here without a cycle.
 */
export interface CreateTestAppAccountArgs {
	/** A generated `test_user_<n>` when omitted. */
	username?: string;
	/** @default DEFAULT_TEST_PASSWORD */
	password_value?: string;
	/** @default [] */
	roles?: Array<string>;
	/** Stored on the account row, for a login by email. */
	email?: string;
	/**
	 * The API token's scope — full authority when omitted. In-process only:
	 * the cross-process `create_account` mints full tokens.
	 */
	api_token_scope?: TokenScope;
}

export interface TestApp {
	app: Hono;
	backend: TestAppServer;
	/**
	 * The assembled `AppServer`. Read what `create_app_server` built here, such as
	 * `require_audit_sse(test_app.server)` or `test_app.server.ws_endpoints[path]`,
	 * rather than capture it in a `create_route_specs` closure.
	 *
	 * Its `close` resolves the `ShutdownDrainGivenUp` report where `cleanup` throws, and
	 * the close when the test finishes then doesn't fail the test for it.
	 */
	server: AppServer;
	surface_spec: AppSurfaceSpec;
	surface: AppSurface;
	route_specs: Array<RouteSpec>;
	/** `TestAccount.create_session_headers` for the bootstrapped keeper. */
	create_session_headers: (extra?: Record<string, string>) => Record<string, string>;
	/** `TestAccount.create_bearer_headers` for the bootstrapped keeper. */
	create_bearer_headers: (extra?: Record<string, string>) => Record<string, string>;
	/**
	 * Build request headers with the keeper's daemon token and no `Origin`. An
	 * `origin` or `referer` in `extra` makes the request anonymous, since the server
	 * discards a daemon token beside either.
	 */
	create_daemon_token_headers: (extra?: Record<string, string>) => Record<string, string>;
	/** Create another account beside the keeper, by inserting its rows directly. */
	create_account: (options?: CreateTestAppAccountArgs) => Promise<TestAppAccount>;
	/**
	 * Check the app's database against the auth-schema invariants now, less
	 * `exclude_db_invariants` — what runs when the test that built the app
	 * finishes, and what `check_db_invariants_after_all` and
	 * `check_db_invariants_after_suite` call for an app built in `beforeAll`.
	 *
	 * @throws Error listing every broken invariant and its rows
	 */
	assert_db_invariants: () => Promise<void>;
	/**
	 * Close the app (`AppServer.close`). A database the app created (no `db`
	 * passed) closes with it or, for an app built in a test, after the invariant
	 * check when that test finishes. A test that gives up on purpose calls
	 * `server.close()`, which resolves the report instead.
	 *
	 * @throws Error naming the `ShutdownDrainGivenUp` report when the drain
	 *   gave up on work still in flight
	 */
	cleanup: () => Promise<void>;
}

/**
 * The bound on a test app's shutdown drain (`shutdown_drain_timeout_ms`), in
 * ms: under vitest's per-test timeout, so a test whose app gives up fails on
 * the give-up rather than timing out, and short, since a test's work in
 * flight is milliseconds. Override through `app_options`.
 */
export const TEST_SHUTDOWN_DRAIN_TIMEOUT_MS = 1000;

/**
 * The `create_app_server` defaults of a test app, spread ahead of `app_options`. A
 * fresh object per call.
 */
const test_app_options = (): Pick<
	AppServerOptions,
	| 'allowed_origins'
	| 'proxy'
	| 'env_schema'
	| 'rate_limiters'
	| 'await_pending_effects'
	| 'auth_cleanup'
	| 'shutdown_drain_timeout_ms'
> => ({
	...create_loopback_app_server_options(),
	// every limiter off unless `app_options` passes one — a rate-limit test
	// enables just the limiter it pins
	rate_limiters: 'disabled_for_testing',
	await_pending_effects: true,
	// off: a background pass would delete rows and write audit rows mid-test.
	// A suite that opts in through `app_options` has the schedule stopped by
	// `cleanup`.
	auth_cleanup: 'off',
	shutdown_drain_timeout_ms: TEST_SHUTDOWN_DRAIN_TIMEOUT_MS
});

/** The tests whose audit counters `create_test_app` has reset — once per run of a test. */
const audit_drift_reset_tests: WeakSet<object> = new WeakSet();

/** The error a test app's close that gave up throws, naming the report. */
const format_close_given_up = (closer: string, given_up: ShutdownDrainGivenUp): string =>
	`create_test_app: ${closer} gave up on work still in flight ${JSON.stringify(given_up)} — ` +
	'a request, WS message or audit write the test left running';

const create_session_headers_builder =
	(cookie_name: string, session_cookie: string) =>
	(extra?: Record<string, string>): Record<string, string> =>
		create_test_request_headers({ cookie: `${cookie_name}=${session_cookie}`, ...extra });

/** Builds `TestAccount.create_bearer_headers`: no `Origin`, beside which the token is discarded. */
const create_bearer_headers_builder =
	(api_token: string) =>
	(extra?: Record<string, string>): Record<string, string> => ({
		host: 'localhost',
		authorization: `Bearer ${api_token}`,
		...extra
	});

/**
 * Create a test app: a bootstrapped backend (`create_test_app_server`) and the
 * server `create_app_server` assembles over it.
 *
 * Its logger is silent. By default it runs no auth cleanup, awaits pending effects
 * before a response returns, and has every rate limiter off. `app_options`
 * overrides these, and a limiter passed there turns on that one alone.
 *
 * Built inside a test (its body or a `beforeEach`), the app lives only for that
 * test. When the test finishes:
 *
 * 1. The database invariants are checked, unless the test failed.
 * 2. The app closes. That fails the test when the close gave up on work still in
 *    flight, unless the test failed already or closed the app itself (`cleanup`,
 *    or `server.close()`).
 * 3. The audit counters are checked, unless the test failed
 *    (`assert_no_audit_drift`). They reset when the test builds its first app. A
 *    test that moves one on purpose resets it once it has asserted it, with
 *    `reset_audit_write_failures`, say.
 *
 * Built in `beforeAll`, none of that happens. In the `afterAll` that closes the
 * app, call `check_db_invariants_after_suite` ahead of the close.
 *
 * @throws Error when called inside a concurrent test, whose finish vitest
 *   can't tell from a sibling's. Build the app in `beforeAll` instead.
 * @throws Error on exclusions `validate_db_invariant_exclusions` refuses
 */
export const create_test_app = async (options: CreateTestAppOptions): Promise<TestApp> => {
	const current_test = TestRunner.getCurrentTest();
	// vitest names whichever concurrent test started last current, so the
	// close at a concurrent test's finish would land on a sibling's app
	if (current_test?.concurrent) {
		throw new Error(
			'create_test_app: built in a concurrent test, whose finish would close the app under a sibling — build it in `beforeAll` and close it in `afterAll`'
		);
	}
	// the audit counters are process-wide: reset at the test's first app, ahead
	// of its assembly, so a second app in the same test doesn't hide what the
	// first one counted
	if (current_test && !audit_drift_reset_tests.has(current_test)) {
		audit_drift_reset_tests.add(current_test);
		reset_audit_drift_counters();
	}
	const { exclude_db_invariants } = options;
	announce_db_invariant_exclusions(exclude_db_invariants, 'create_test_app');
	const test_server = await create_test_app_server(options);

	// a static token, never rotated
	const test_daemon_token = generate_daemon_token();
	const daemon_token_state: DaemonTokenState = {
		current_token: test_daemon_token,
		keeper_account_id: test_server.account.id
	};

	// closes the database `create_test_app_server` opened (a no-op for a supplied `db`)
	const release_db = (): Promise<void> => test_server.close();

	let result: AppServer;
	try {
		result = await create_app_server({
			...test_app_options(),
			// the app's close leaves the database open: an app built in a test keeps
			// it for the invariant check when the test finishes, which may follow a
			// close the test made itself, and `release_db` closes it after that
			backend: { ...test_server, close: async () => {} },
			session_cookie_name: options.session_cookie_name,
			daemon_token_state,
			rpc_endpoints: options.rpc_endpoints,
			bootstrap: options.bootstrap,
			...options.app_options,
			create_route_specs: options.create_route_specs
		});
	} catch (error) {
		return close_after_error(release_db, error);
	}
	const { app, surface_spec } = result;

	const cookie_name = options.session_cookie_name;
	const { password = stub_password_deps } = options;

	const create_session_headers = create_session_headers_builder(
		cookie_name,
		test_server.session_cookie
	);
	const create_bearer_headers = create_bearer_headers_builder(test_server.api_token);

	const create_daemon_token_headers = (extra?: Record<string, string>): Record<string, string> => ({
		host: 'localhost',
		[DAEMON_TOKEN_HEADER]: test_daemon_token,
		...extra
	});

	let account_counter = 0;

	const create_account = async (
		account_options?: CreateTestAppAccountArgs
	): Promise<TestAppAccount> => {
		account_counter++;
		const bootstrapped = await create_test_account_with_credentials({
			db: test_server.deps.db,
			keyring: test_server.keyring,
			password,
			username: account_options?.username ?? `test_user_${account_counter}`,
			password_value: account_options?.password_value ?? DEFAULT_TEST_PASSWORD,
			roles: account_options?.roles ?? [],
			...(account_options?.email !== undefined && { email: account_options.email }),
			...(account_options?.api_token_scope !== undefined && {
				api_token_scope: account_options.api_token_scope
			})
		});

		return {
			...bootstrapped,
			create_session_headers: create_session_headers_builder(
				cookie_name,
				bootstrapped.session_cookie
			),
			create_bearer_headers: create_bearer_headers_builder(bootstrapped.api_token)
		};
	};

	const check_db_invariants = (): Promise<void> =>
		assert_db_invariants({ db: test_server.deps.db }, 'in-process', exclude_db_invariants);

	// a test that closes the app itself owns the outcome
	let closed_by_test = false;
	const close = async (): Promise<ShutdownDrainGivenUp> => {
		closed_by_test = true;
		// built in a test, the database waits for the check when it finishes
		if (current_test) return result.close();
		let given_up: ShutdownDrainGivenUp;
		try {
			given_up = await result.close();
		} catch (error) {
			return close_after_error(release_db, error);
		}
		await release_db();
		return given_up;
	};
	// one hook, so the check runs ahead of the close
	if (current_test) {
		// a `describe_db` check over the same database stands aside for this one
		note_app_checks_db_invariants(test_server.deps.db);
		onTestFinished(async ({ task }) => {
			// vitest reuses the task on a retry or repeat, which resets afresh
			audit_drift_reset_tests.delete(task);
			const failed = task.result?.state === 'fail';
			// the close runs whatever the check found; a violation is the report
			let violation: { error: unknown } | null = null;
			if (!failed) {
				try {
					await check_db_invariants();
				} catch (error) {
					violation = { error };
				}
			}
			const owned_by_test = closed_by_test;
			// every close runs whatever came before; the violation is reported ahead of
			// their errors, and an audit drift ahead of it
			const errors: Array<unknown> = violation ? [violation.error] : [];
			let given_up: ShutdownDrainGivenUp | null = null;
			try {
				given_up = await result.close();
			} catch (error) {
				errors.push(error);
			}
			try {
				await release_db();
			} catch (error) {
				errors.push(error);
			}
			// after the close, which drains the audit writes still in flight; a
			// test that fails a write on purpose resets its counter once asserted
			if (!failed) {
				try {
					assert_no_audit_drift();
				} catch (error) {
					errors.unshift(error);
				}
			}
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1) throw new AggregateError(errors, to_error_message(errors[0]));
			if (!failed && !owned_by_test && given_up && shutdown_gave_up(given_up)) {
				throw new Error(format_close_given_up('the close when the test finished', given_up));
			}
		});
	}

	return {
		app,
		backend: test_server,
		server: { ...result, close },
		surface_spec,
		surface: surface_spec.surface,
		route_specs: surface_spec.route_specs,
		create_session_headers,
		create_bearer_headers,
		create_daemon_token_headers,
		create_account,
		assert_db_invariants: check_db_invariants,
		// the server's `close`, not the backend's: it also stops an auth cleanup
		// schedule a suite opted into
		cleanup: async () => {
			const given_up = await close();
			if (shutdown_gave_up(given_up)) throw new Error(format_close_given_up('cleanup', given_up));
		}
	};
};
