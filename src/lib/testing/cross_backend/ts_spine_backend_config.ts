import '../assert_dev_env.ts';

/**
 * Cross-process `BackendConfig` presets for fuz_app's domain-free **TS**
 * spine test binary (`src/test/cross_backend/testing_spine_server_{node,bun}.ts`).
 *
 * The TS analog of `rust_spine_stub_backend_config` (which spawns the Rust spine):
 * these spawn fuz_app's own TS impl over real HTTP with no domain layer, so
 * the `cross_backend_ts_node` / `cross_backend_ts_bun` self-test projects
 * verify fuz_app's wire path in its own repo on both JS runtimes. Each runs over
 * in-memory pglet unless `database_url` names another database.
 *
 * The binary writes its daemon token to `{FUZ_TESTING_TS_SPINE_DIR}/run/daemon_token`;
 * anchoring the dir to `paths.root` makes that equal `paths.daemon_token_path`,
 * which `spawn_backend` reads after the health probe.
 *
 * @module
 */

import type { BackendConfig } from './backend_config.ts';
import {
	to_reference_spine_capabilities,
	type BackendCapabilities,
	type ConsumerCapabilities
} from './capabilities.ts';
import { default_test_backend_paths } from './build_test_backend_paths.ts';
import {
	action_rate_limit_env,
	make_default_ts_backend_config,
	timing_env,
	ts_default_capabilities
} from './default_backend_configs.ts';
import {
	LOGIN_RATE_LIMIT_ENABLED_ENV,
	SPINE_SSE_PATH,
	CONSUMER_TESTING_BACKDOOR_METHODS,
	TS_SPINE_DIR_ENV
} from './spine_surface_constants.ts';

/**
 * What the Node spine binary declares, as any backend would:
 * `ts_default_capabilities`, with every `MountFlag` `true` and every
 * `CONSUMER_TESTING_BACKDOOR_METHODS` entry, since the binary mounts them all.
 * `ws_refusal_body` stays `false`, as `@hono/node-server` drops a refused
 * upgrade's body.
 */
const ts_spine_declared_capabilities: ConsumerCapabilities = Object.freeze({
	...ts_default_capabilities,
	ws: true,
	sse: true,
	cell_crud: true,
	cell_relations: true,
	fact_serving: true,
	fact_serving_admin_hash: true,
	ready: true,
	peer_request: true,
	ws_account_actions: true,
	ws_role_gated: true,
	testing_backdoors: CONSUMER_TESTING_BACKDOOR_METHODS
});

/**
 * Capabilities for the Node spine binary: its declared ones, with every reference
 * policy `true` and the reference backdoors added
 * (`to_reference_spine_capabilities`). `full_spine_mount.ts` mounts them.
 */
const ts_spine_capabilities: BackendCapabilities = to_reference_spine_capabilities(
	ts_spine_declared_capabilities
);

/**
 * What the **Bun** spine binary declares — the Node binary's with
 * `ws_unread_ping_cut: false` (Bun keeps a client that pings and reads nothing),
 * `ws_refusal_body: true` (`Bun.serve` sends a refused upgrade's response as
 * built) and `runtime_refusals: ['repeated_host']`: from Bun 1.5.0, the tested
 * floor, its parser answers a second `Host` line with a bodiless `400`, and the
 * host gate still answers an empty `Host`. It resolves an encoded dot segment.
 */
const ts_spine_bun_declared_capabilities: ConsumerCapabilities = Object.freeze({
	...ts_spine_declared_capabilities,
	ws_unread_ping_cut: false,
	ws_refusal_body: true,
	runtime_refusals: Object.freeze(['repeated_host'] as const)
});

/** Capabilities for the Bun spine binary, as `ts_spine_capabilities` are the Node one's. */
const ts_spine_bun_capabilities: BackendCapabilities = to_reference_spine_capabilities(
	ts_spine_bun_declared_capabilities
);

/** Default port for the Node TS spine binary — slots beside the Rust `spine_stub` (1177). */
export const TS_SPINE_NODE_DEFAULT_PORT = 1178;

/** Default port for the Bun TS spine binary. */
export const TS_SPINE_BUN_DEFAULT_PORT = 1180;

/** Entry module spawned for the Node TS spine binary. */
export const TS_SPINE_NODE_ENTRY = 'src/test/cross_backend/testing_spine_server_node.ts';

/** Entry module spawned for the Bun TS spine binary. */
export const TS_SPINE_BUN_ENTRY = 'src/test/cross_backend/testing_spine_server_bun.ts';

/**
 * Options of the TS spine presets. The limiter and timing fields mirror
 * `SpineStubBackendConfigOptions`: edit both.
 */
export interface TsSpineBackendConfigOptions {
	/** Listening port. Defaults per runtime (`1178` Node, `1180` Bun). */
	readonly port?: number;
	/** Database URL. Default `'memory://'` (in-memory pglet). */
	readonly database_url?: string;
	/**
	 * Backend name — labels the spawn in errors and logs, and names its
	 * directory under `os.tmpdir()` (`default_test_backend_paths`, namespaced
	 * by the running repo). Defaults per runtime (`ts_spine_node`,
	 * `ts_spine_bun`). Give each backend spawned alongside another of its
	 * runtime its own name, so their bootstrap and daemon-token files don't
	 * collide.
	 */
	readonly name?: string;
	/**
	 * Enable the login rate limiters (per-IP, per-account failures, and per-account
	 * successes) and the bootstrap one (`FUZ_LOGIN_RATE_LIMIT_ENABLED=true`). Off by
	 * default, since the standard cross suites send many logins from loopback, which
	 * a live limiter would answer 429. The binary always trusts `127.0.0.1` and
	 * `::1` as proxies, so the per-IP limiters key on the client IP that
	 * `X-Forwarded-For` names.
	 */
	readonly enable_login_rate_limit?: boolean;
	/**
	 * Enable the action rate limiters (`FUZ_ACTION_RATE_LIMIT_ENABLED=true`): one
	 * per-IP, one per-account, and one per-account mutation limiter, shared by the
	 * RPC and WS endpoints. Off by default, like `enable_login_rate_limit`.
	 */
	readonly enable_action_rate_limit?: boolean;
	/**
	 * Replace every action limiter's `max_attempts` — IP, account and mutation
	 * (`FUZ_ACTION_RATE_LIMIT_MAX_ATTEMPTS`) so a suite reaches the cap in a few
	 * calls. Requires `enable_action_rate_limit` — the binary refuses to boot
	 * otherwise.
	 */
	readonly action_rate_limit_max_attempts?: number;
	/**
	 * Put a per-method budget of this many attempts on
	 * `ACTION_METHOD_RATE_LIMIT_METHOD` (`FUZ_ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS`),
	 * stacked on its class limiter. Requires `enable_action_rate_limit` — the
	 * binary refuses to boot otherwise.
	 */
	readonly action_method_rate_limit_max_attempts?: number;
	/**
	 * Replace the audit stream's keep-alive interval
	 * (`FUZ_AUDIT_SSE_KEEP_ALIVE_MS`), so a suite sees keep-alives without
	 * waiting out the 15 s default.
	 */
	readonly audit_sse_keep_alive_ms?: number;
	/**
	 * Replace the WS endpoints' receive timeout (`FUZ_WS_RECEIVE_TIMEOUT_MS`),
	 * so a suite sees a silent socket closed without waiting out the 60 s
	 * default.
	 */
	readonly ws_receive_timeout_ms?: number;
	/**
	 * Replace the request pool checkout bound, 5 s by default
	 * (`FUZ_DB_CHECKOUT_TIMEOUT_MS`). Postgres only — over `memory://` the binary
	 * warns and runs unbounded.
	 */
	readonly db_checkout_timeout_ms?: number;
	/**
	 * Replace the audit write pool checkout bound, 30 s by default
	 * (`FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS`), Postgres only.
	 */
	readonly db_audit_checkout_timeout_ms?: number;
}

/** `extra_env` with the login-rate-limit toggle, when enabled. Both spine binaries read it. */
const login_rate_limit_env = (enable: boolean | undefined): Record<string, string> =>
	enable ? { [LOGIN_RATE_LIMIT_ENABLED_ENV]: 'true' } : {};

/**
 * `BackendConfig` for the Node TS spine binary — spawned on plain Node (type
 * stripping, with the `development` condition the testing modules assert),
 * so the spawned process is the server itself and teardown, which holds it to
 * exit `0`, reads the shutdown's own exit code.
 */
export const ts_spine_node_backend_config = (
	options: TsSpineBackendConfigOptions = {}
): BackendConfig => {
	const {
		port = TS_SPINE_NODE_DEFAULT_PORT,
		database_url,
		enable_login_rate_limit,
		name = 'ts_spine_node'
	} = options;
	const paths = default_test_backend_paths(name);
	return {
		...make_default_ts_backend_config({
			name,
			port,
			start_command: ['node', '--conditions=development', TS_SPINE_NODE_ENTRY],
			database_url,
			paths,
			daemon_token_dir_env: TS_SPINE_DIR_ENV,
			extra_env: {
				...login_rate_limit_env(enable_login_rate_limit),
				...action_rate_limit_env(options),
				...timing_env(options)
			},
			capabilities: ts_spine_declared_capabilities
		}),
		capabilities: ts_spine_capabilities,
		sse_path: SPINE_SSE_PATH
	};
};

/**
 * `BackendConfig` for the Bun TS spine binary — spawned via `bun run`.
 * `Bun.serve` is built in; the WS upgrade comes from the optional `@hono/bun`
 * peer dep.
 */
export const ts_spine_bun_backend_config = (
	options: TsSpineBackendConfigOptions = {}
): BackendConfig => {
	const {
		port = TS_SPINE_BUN_DEFAULT_PORT,
		database_url,
		enable_login_rate_limit,
		name = 'ts_spine_bun'
	} = options;
	const paths = default_test_backend_paths(name);
	return {
		...make_default_ts_backend_config({
			name,
			port,
			start_command: ['bun', 'run', TS_SPINE_BUN_ENTRY],
			database_url,
			paths,
			daemon_token_dir_env: TS_SPINE_DIR_ENV,
			extra_env: {
				...login_rate_limit_env(enable_login_rate_limit),
				...action_rate_limit_env(options),
				...timing_env(options)
			},
			capabilities: ts_spine_bun_declared_capabilities
		}),
		capabilities: ts_spine_bun_capabilities,
		sse_path: SPINE_SSE_PATH
	};
};
