import '../assert_dev_env.ts';

/**
 * Family-shared `BackendConfig` builders for cross-process test backends.
 *
 * Two consumer-facing factories — `make_default_ts_backend_config`
 * and `make_default_rust_backend_config` — own the common shape
 * for the JS-runtime (Node, Bun) and Rust families respectively.
 * Per-backend factories in consumer projects compose a small
 * declaration against one of these and add consumer-specific env vars
 * via `extra_env`.
 *
 * Defaults baked in by family:
 *
 * Both also tee the backend's output into `backend.log` under its temp root
 * and fail teardown on an error line no allowance names
 * (`DefaultBackendLogOptions`, `backend_log.ts`).
 *
 * - **TS** — `'memory://'` (in-memory pglet), 30s startup window, and
 *   `PUBLIC_LOG_LEVEL` set to `TS_BACKEND_LOG_LEVEL`, which the binary's root
 *   applies with fuz_util's `configure_log_from_env` (fuz_util 0.85 and later;
 *   earlier, the `Logger` reads it itself).
 * - **Rust** — a caller-supplied `postgres://` URL, the database the harness
 *   provisioned for it (`open_test_database`: a `pglet_server` of its own, or a
 *   PostgreSQL database under `FUZ_TEST_POSTGRES_URL`) — the binary connects
 *   over the wire, so the TS family's in-process `memory://` is out of its
 *   reach — and a 120s startup window (cargo first-build cost).
 *
 * Both builders default `port_env_var` to `'PORT'`. Consumers whose
 * binary reads a different name (e.g. zzz's `ZZZ_PORT`) override. Both bind
 * `HOST` to `DEFAULT_TEST_BACKEND_HOST` (`127.0.0.1`), and, given the name of
 * the binary's daemon-token directory env var (`daemon_token_dir_env`), set it
 * to the `{dir}` whose `{dir}/run/daemon_token` is the bootstrap's
 * `daemon_token_path` (`to_daemon_token_dir`).
 *
 * Common across both families: `/api/rpc`, `/api/ws`, `/health`,
 * `/api/account/bootstrap`, `cookie_name: '__Host-fuz_session'`, the standard
 * bootstrap block keyed off `default_test_*` constants. Builders call
 * `default_test_backend_paths(name)` (a repo-namespaced tmpdir) internally
 * when the optional `paths` is omitted.
 *
 * @module
 */

import { basename, dirname, join } from 'node:path';

import type { BackendBootstrapConfig, BackendConfig } from './backend_config.ts';
import {
	to_consumer_backend_capabilities,
	type ConsumerCapabilities,
	type FamilyDefaultCapabilities
} from './capabilities.ts';
import {
	SPINE_CROSS_SUITE_BACKEND_ERRORS,
	type BackendLogAllowance,
	type BackendLogConfig
} from './backend_log.ts';
import { default_test_backend_paths, type TestBackendPaths } from './build_test_backend_paths.ts';
import {
	default_test_bootstrap_token,
	default_test_cookie_keys,
	default_test_keeper_password,
	default_test_keeper_username
} from './default_secrets.ts';
import {
	ACTION_RATE_LIMIT_ENABLED_ENV,
	ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV,
	ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS_ENV,
	AUDIT_SSE_KEEP_ALIVE_MS_ENV,
	SPINE_ACCOUNT_BOOTSTRAP_PATH,
	SPINE_RPC_PATH,
	SPINE_WS_PATH,
	WS_RECEIVE_TIMEOUT_MS_ENV
} from './spine_surface_constants.ts';

/**
 * The `HOST` both builders bind a backend to — loopback IPv4, since
 * `localhost` can resolve to `::1` and a backend bound there misses a client
 * that connects to `127.0.0.1` (the raw-socket suites, a git hook calling
 * back). `base_url` stays `http://localhost:<port>`, which reaches it.
 */
export const DEFAULT_TEST_BACKEND_HOST = '127.0.0.1';

/**
 * The directory a binary writing its daemon token to `{dir}/run/daemon_token`
 * is given, so the token lands at `daemon_token_path`.
 *
 * @param daemon_token_path - where the harness reads the token
 * @returns the `{dir}` of that layout
 * @throws Error when the path is not `.../run/daemon_token`, which no such
 *   directory can produce
 */
export const to_daemon_token_dir = (daemon_token_path: string): string => {
	const run_dir = dirname(daemon_token_path);
	if (basename(daemon_token_path) !== 'daemon_token' || basename(run_dir) !== 'run') {
		throw new Error(
			`daemon_token_dir_env needs a daemon_token_path of the form {dir}/run/daemon_token, ` +
				`got ${daemon_token_path}`
		);
	}
	return dirname(run_dir);
};

/**
 * The env entry `daemon_token_dir_env` names, pointing the binary at the
 * directory whose layout puts the token at the bootstrap's `daemon_token_path`.
 */
const daemon_token_dir_entry = (
	daemon_token_dir_env: string | undefined,
	bootstrap: BackendBootstrapConfig
): Record<string, string> =>
	daemon_token_dir_env === undefined
		? {}
		: { [daemon_token_dir_env]: to_daemon_token_dir(bootstrap.daemon_token_path) };

/** Options for `action_rate_limit_env`. */
export interface ActionRateLimitEnvOptions {
	readonly enable_action_rate_limit?: boolean;
	readonly action_rate_limit_max_attempts?: number;
	readonly action_method_rate_limit_max_attempts?: number;
}

/**
 * The `extra_env` entries carrying the action rate-limit toggles, shared by the
 * TS and Rust backend configs so one option pair drives both impls.
 * `action_rate_limit_max_attempts` and `action_method_rate_limit_max_attempts`
 * are passed through even without the enable flag, so the binary refuses the
 * combination instead of the harness hiding it.
 */
export const action_rate_limit_env = (
	options: ActionRateLimitEnvOptions
): Record<string, string> => ({
	...(options.enable_action_rate_limit ? { [ACTION_RATE_LIMIT_ENABLED_ENV]: 'true' } : {}),
	...(options.action_rate_limit_max_attempts !== undefined
		? { [ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV]: String(options.action_rate_limit_max_attempts) }
		: {}),
	...(options.action_method_rate_limit_max_attempts !== undefined
		? {
				[ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS_ENV]: String(
					options.action_method_rate_limit_max_attempts
				)
			}
		: {})
});

/** Options for `timing_env`. */
export interface TimingEnvOptions {
	/** The audit stream's keep-alive interval in ms (`AUDIT_SSE_KEEP_ALIVE_MS_ENV`). */
	readonly audit_sse_keep_alive_ms?: number;
	/** The WS endpoints' receive timeout in ms (`WS_RECEIVE_TIMEOUT_MS_ENV`). */
	readonly ws_receive_timeout_ms?: number;
	/** The pool checkout bound of a request in ms (`FUZ_DB_CHECKOUT_TIMEOUT_MS`). */
	readonly db_checkout_timeout_ms?: number;
	/** The pool checkout bound of an audit write in ms (`FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS`). */
	readonly db_audit_checkout_timeout_ms?: number;
}

/**
 * The `extra_env` entries carrying the timing overrides, shared by the TS and
 * Rust backend configs so one option drives both impls. Each value is passed
 * through as given, so the binary refuses a bad one instead of the harness
 * hiding it.
 */
export const timing_env = (options: TimingEnvOptions): Record<string, string> => ({
	...(options.audit_sse_keep_alive_ms !== undefined
		? { [AUDIT_SSE_KEEP_ALIVE_MS_ENV]: String(options.audit_sse_keep_alive_ms) }
		: {}),
	...(options.ws_receive_timeout_ms !== undefined
		? { [WS_RECEIVE_TIMEOUT_MS_ENV]: String(options.ws_receive_timeout_ms) }
		: {}),
	// production vars (`BaseServerEnv`), so no test-only constant names them
	...(options.db_checkout_timeout_ms !== undefined
		? { FUZ_DB_CHECKOUT_TIMEOUT_MS: String(options.db_checkout_timeout_ms) }
		: {}),
	...(options.db_audit_checkout_timeout_ms !== undefined
		? { FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS: String(options.db_audit_checkout_timeout_ms) }
		: {})
});

/**
 * Capabilities shared by TS-family backends — only what the family
 * guarantees: the declared spine surface's mounts and the behavior of its
 * reference runtime, Node. Carries no `MountFlag`, no reference policy, and no
 * `testing_backdoors`; each backend config states those itself
 * (`FamilyDefaultCapabilities`).
 */
export const ts_default_capabilities: FamilyDefaultCapabilities = Object.freeze({
	// The account-lifecycle verbs are on the declared surface
	// (`create_admin_actions`), which every TS backend running the standard
	// suites mounts.
	account_lifecycle: true,
	// `GET /api/account/status` is bundled into `create_account_route_specs`, so
	// every TS backend mounting account routes serves it.
	account_status: true,
	// Node (`ws`) hands frames pipelined with the upgrade request to the
	// socket. A Bun-served backend overrides to `false` (see the bun spine
	// config) — `Bun.serve` answers such a request `400` when the upgrade
	// follows an asynchronous check.
	ws_handshake_pipelining: true,
	// `@hono/node-server` drops a refused upgrade's body, so a Node-served backend
	// sends none. A Bun-served one overrides to `true`.
	ws_refusal_body: false,
	// `@hono/node-server` answers an upgrade whose first `Host` line is empty
	// with a bodiless 400 before the app runs. A Bun-served one overrides to `[]`.
	ws_upgrade_runtime_refusals: Object.freeze(['empty_host'] as const),
	// Node builds the request's URL by the WHATWG parser, dot segments resolved;
	// Bun does the same.
	runtime_resolves_dot_segments: true,
	// `create_app_server`'s unmatched-route handler answers outside `/api`
	// unless the backend mounts a static fallback of its own there.
	spine_fallback: true,
	// `create_app_server` mounts the host gate unless `host_gate: false`.
	host_gate: true
});

/**
 * Capabilities for the Rust family — only what the family guarantees, as with
 * `ts_default_capabilities`: the declared spine surface's mounts and the
 * behavior of hyper. Carries no `MountFlag`, no reference policy, and no
 * `testing_backdoors`.
 */
export const rust_default_capabilities: FamilyDefaultCapabilities = Object.freeze({
	// The account-lifecycle verbs are in the spine's admin action set, on the
	// declared surface every Rust spine backend running the standard suites
	// mounts.
	account_lifecycle: true,
	// The Rust `account_router` bundles `/status` into the account routes, so
	// every Rust spine serving the account surface serves it.
	account_status: true,
	// hyper hands bytes pipelined after the upgrade request to the upgraded
	// stream, where they wait for the read loop that starts at admission.
	ws_handshake_pipelining: true,
	// axum sends a refused upgrade's response as built, body included.
	ws_refusal_body: true,
	// hyper hands an upgrade with an empty `Host` to the host gate.
	ws_upgrade_runtime_refusals: Object.freeze([]),
	// axum routes the raw path, dot segments kept.
	runtime_resolves_dot_segments: false,
	// `fuz_actions::server::fallback_group` answers outside `/api` unless the
	// backend's fallback group is its own.
	spine_fallback: true,
	// `compose_stack` mounts the host gate unless `StackOptions::host_gate` is off.
	host_gate: true
});

/** Bootstrap block built from the default secrets + supplied paths. */
const build_default_bootstrap = (
	paths: TestBackendPaths,
	overrides?: Partial<BackendBootstrapConfig>
): BackendBootstrapConfig => ({
	token_path: paths.bootstrap_token_path,
	token: default_test_bootstrap_token,
	username: default_test_keeper_username,
	password: default_test_keeper_password,
	daemon_token_path: paths.daemon_token_path,
	...overrides
});

/** The backend log options both family builders take. */
export interface DefaultBackendLogOptions {
	/**
	 * The file `spawn_backend` tees the backend's output into, checked at
	 * teardown (`BackendConfig.log`). Defaults to `backend.log` under the
	 * backend's temp root (`paths.root`); `null` keeps no log and checks
	 * nothing.
	 */
	readonly log_path?: string | null;
	/**
	 * Error lines the backend may log beside `SPINE_CROSS_SUITE_BACKEND_ERRORS`
	 * (what the shipped cross suites provoke on purpose) — what a consumer's
	 * own suites provoke, each with its reason.
	 */
	readonly log_allow_errors?: ReadonlyArray<BackendLogAllowance>;
}

/** The `BackendConfig.log` a builder sets, or none for `log_path: null`. */
const to_default_backend_log = (
	paths: TestBackendPaths,
	options: DefaultBackendLogOptions
): { log?: BackendLogConfig } => {
	const { log_path = join(paths.root, 'backend.log'), log_allow_errors = [] } = options;
	return log_path === null
		? {}
		: {
				log: {
					path: log_path,
					allow_errors: [...SPINE_CROSS_SUITE_BACKEND_ERRORS, ...log_allow_errors]
				}
			};
};

export interface MakeDefaultTsBackendConfigOptions extends DefaultBackendLogOptions {
	/** Diagnostic label; also names the tmpdir (`default_test_backend_paths`) when `paths` is omitted. */
	readonly name: string;
	/** TCP port the binary listens on. */
	readonly port: number;
	/** argv passed to the spawn (first entry is the binary). */
	readonly start_command: ReadonlyArray<string>;
	/** Defaults to `'memory://'` (in-memory pglet). */
	readonly database_url?: string;
	/** Merged on top of the generic env baseline; later keys win. */
	readonly extra_env?: Readonly<Record<string, string>>;
	/**
	 * Every capability a consumer states: spread `ts_default_capabilities` and
	 * add each `MountFlag` and the `testing_backdoors` list. Required, so a
	 * mount flag or the backdoor list left out is a type error rather than a
	 * suite that silently skips. The reference policies are no consumer's: the
	 * builder sets each `false` (`to_consumer_backend_capabilities`).
	 */
	readonly capabilities: ConsumerCapabilities;
	/** Pre-computed paths; defaults to `default_test_backend_paths(name)`. */
	readonly paths?: TestBackendPaths;
	/** Override individual bootstrap fields (username/password/token). */
	readonly bootstrap_overrides?: Partial<BackendBootstrapConfig>;
	/**
	 * Env-var name the binary reads for its port. Defaults to `'PORT'`.
	 * Consumers whose binary reads a different name (e.g. `'ZZZ_PORT'`)
	 * override.
	 */
	readonly port_env_var?: string;
	/**
	 * Session cookie name the binary's server is assembled with (`session_cookie_name`).
	 * Defaults to `'__Host-fuz_session'`. Must match the consumer's session cookie name
	 * — the harness threads the `_testing_reset`-returned keeper cookie into
	 * its jar under this name, so a mismatch surfaces as 401s on the
	 * `create_account` path (e.g. fuz_forge uses `'__Host-fuz_forge_session'`).
	 */
	readonly cookie_name?: string;
	/**
	 * Env var naming the directory the binary writes its daemon token under
	 * (`{dir}/run/daemon_token`), e.g. `'MY_APP_DAEMON_TOKEN_DIR'`. Given, it
	 * is set to the directory that layout puts the token at the bootstrap's
	 * `daemon_token_path` (`to_daemon_token_dir`) — the file `spawn_backend`
	 * reads — and a path in another layout throws. Omit it for a binary that
	 * derives the path otherwise.
	 */
	readonly daemon_token_dir_env?: string;
}

/**
 * The `PUBLIC_LOG_LEVEL` a TS-family backend gets — `'warn'`, so its errors
 * and warnings reach its output without a line per request. Set through the
 * env, not a `Logger` level in `start_testing_server`, because the binary's
 * root passes its env to fuz_util's `configure_log_from_env` (fuz_util 0.85
 * and later; earlier, the `Logger` reads it itself), which makes it the
 * default level of every `Logger` the binary builds, the app's own included.
 * A root that doesn't call it logs at fuz_util's unconfigured default.
 * Override it with `extra_env`.
 */
export const TS_BACKEND_LOG_LEVEL = 'warn';

/**
 * Shared builder for TS-family backends (Node + Bun). Owns the common
 * env baseline (NODE_ENV, HOST, PORT, in-memory pglet, cookie keys,
 * bootstrap token path, `PUBLIC_LOG_LEVEL`) so per-backend factories only
 * declare what genuinely differs.
 */
export const make_default_ts_backend_config = (
	opts: MakeDefaultTsBackendConfigOptions
): BackendConfig => {
	const {
		name,
		port,
		start_command,
		database_url = 'memory://',
		extra_env,
		capabilities,
		paths = default_test_backend_paths(name),
		bootstrap_overrides,
		port_env_var = 'PORT',
		cookie_name = '__Host-fuz_session',
		daemon_token_dir_env
	} = opts;
	const bootstrap = build_default_bootstrap(paths, bootstrap_overrides);
	return {
		name,
		start_command,
		base_url: `http://localhost:${port}`,
		rpc_path: SPINE_RPC_PATH,
		ws_path: SPINE_WS_PATH,
		health_path: '/health',
		bootstrap_path: SPINE_ACCOUNT_BOOTSTRAP_PATH,
		cookie_name,
		startup_timeout_ms: 30_000,
		env: {
			NODE_ENV: 'development',
			HOST: DEFAULT_TEST_BACKEND_HOST,
			[port_env_var]: String(port),
			DATABASE_URL: database_url,
			SECRET_FUZ_COOKIE_KEYS: default_test_cookie_keys,
			FUZ_ALLOWED_ORIGINS: 'http://localhost:*',
			// any port, so a harness can spawn on whichever is free — a wildcard,
			// which boots only with the opt-in
			FUZ_ALLOW_ORIGIN_WILDCARDS: 'true',
			FUZ_BOOTSTRAP_TOKEN_PATH: paths.bootstrap_token_path,
			// the binary's root reads it with `configure_log_from_env`
			PUBLIC_LOG_LEVEL: TS_BACKEND_LOG_LEVEL,
			...daemon_token_dir_entry(daemon_token_dir_env, bootstrap),
			...extra_env
		},
		bootstrap,
		capabilities: to_consumer_backend_capabilities(capabilities),
		...to_default_backend_log(paths, opts)
	};
};

export interface MakeDefaultRustBackendConfigOptions extends DefaultBackendLogOptions {
	/** Diagnostic label; also names the tmpdir (`default_test_backend_paths`) when `paths` is omitted. */
	readonly name: string;
	/** TCP port the binary listens on. */
	readonly port: number;
	/** argv passed to the spawn (first entry is the binary). */
	readonly start_command: ReadonlyArray<string>;
	/**
	 * Required — the `postgres://` URL of the database the harness provisioned
	 * for the backend (`open_test_database`, through
	 * `create_cross_backend_global_setup`'s `databases`): the binary connects
	 * over the wire, to a `pglet_server` or PostgreSQL.
	 */
	readonly database_url: string;
	/** Merged on top of the generic env baseline; later keys win. */
	readonly extra_env?: Readonly<Record<string, string>>;
	/**
	 * Every capability a consumer states: spread `rust_default_capabilities`
	 * and add each `MountFlag` and the `testing_backdoors` list. Required, so a
	 * mount flag or the backdoor list left out is a type error rather than a
	 * suite that silently skips. The reference policies are no consumer's: the
	 * builder sets each `false` (`to_consumer_backend_capabilities`).
	 */
	readonly capabilities: ConsumerCapabilities;
	/** Pre-computed paths; defaults to `default_test_backend_paths(name)`. */
	readonly paths?: TestBackendPaths;
	/** Override individual bootstrap fields (username/password/token). */
	readonly bootstrap_overrides?: Partial<BackendBootstrapConfig>;
	/**
	 * Env-var name the binary reads for its port. Defaults to `'PORT'`.
	 * Consumers whose binary reads a different name (e.g. `'ZZZ_PORT'`)
	 * override.
	 */
	readonly port_env_var?: string;
	/**
	 * Initial value for `RUST_LOG`. Defaults to `'info'`. Consumers pass
	 * their binary-specific module filter
	 * (e.g. `'info,zzz_server=info,testing_zzz_server=info'`).
	 */
	readonly rust_log?: string;
	/**
	 * Session cookie name the binary uses. Defaults to `'__Host-fuz_session'`.
	 * Must match the consumer's session cookie name (see the TS builder's note).
	 */
	readonly cookie_name?: string;
	/**
	 * Env var naming the directory the binary writes its daemon token under
	 * (`{dir}/run/daemon_token`), e.g. `'MY_APP_DAEMON_TOKEN_DIR'`. Given, it
	 * is set to the directory that layout puts the token at the bootstrap's
	 * `daemon_token_path` (`to_daemon_token_dir`) — the file `spawn_backend`
	 * reads — and a path in another layout throws. Omit it for a binary that
	 * derives the path otherwise.
	 */
	readonly daemon_token_dir_env?: string;
}

/**
 * Shared builder for Rust-family backends. Owns the common env baseline
 * (RUST_LOG, HOST, port, the provisioned database, cookie keys, bootstrap
 * token path) plus the 120s startup window for cargo's first-run build cost.
 */
export const make_default_rust_backend_config = (
	opts: MakeDefaultRustBackendConfigOptions
): BackendConfig => {
	const {
		name,
		port,
		start_command,
		database_url,
		extra_env,
		capabilities,
		paths = default_test_backend_paths(name),
		bootstrap_overrides,
		port_env_var = 'PORT',
		rust_log = 'info',
		cookie_name = '__Host-fuz_session',
		daemon_token_dir_env
	} = opts;
	const bootstrap = build_default_bootstrap(paths, bootstrap_overrides);
	return {
		name,
		start_command,
		base_url: `http://localhost:${port}`,
		rpc_path: SPINE_RPC_PATH,
		ws_path: SPINE_WS_PATH,
		health_path: '/health',
		bootstrap_path: SPINE_ACCOUNT_BOOTSTRAP_PATH,
		cookie_name,
		startup_timeout_ms: 120_000,
		env: {
			RUST_LOG: rust_log,
			HOST: DEFAULT_TEST_BACKEND_HOST,
			[port_env_var]: String(port),
			DATABASE_URL: database_url,
			SECRET_FUZ_COOKIE_KEYS: default_test_cookie_keys,
			FUZ_ALLOWED_ORIGINS: 'http://localhost:*',
			// any port, so a harness can spawn on whichever is free — a wildcard,
			// which boots only with the opt-in
			FUZ_ALLOW_ORIGIN_WILDCARDS: 'true',
			FUZ_BOOTSTRAP_TOKEN_PATH: paths.bootstrap_token_path,
			...daemon_token_dir_entry(daemon_token_dir_env, bootstrap),
			...extra_env
		},
		bootstrap,
		capabilities: to_consumer_backend_capabilities(capabilities),
		...to_default_backend_log(paths, opts)
	};
};
