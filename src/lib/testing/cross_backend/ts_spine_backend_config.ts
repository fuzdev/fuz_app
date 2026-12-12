import '../assert_dev_env.ts';

/**
 * Cross-process `BackendConfig` presets for fuz_app's domain-free **TS**
 * spine test binary (`src/test/cross_backend/testing_spine_server_{node,bun}.ts`).
 *
 * The TS analog of `rust_spine_stub_backend_config` (which spawns the Rust spine):
 * these spawn fuz_app's own TS impl over real HTTP with no domain layer, so
 * the `cross_backend_ts_node` / `cross_backend_ts_bun` self-test projects
 * verify fuz_app's wire path in its own repo on both JS runtimes. All run
 * against in-memory pglet (`memory://`) — no external Postgres, unlike the
 * Rust path.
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
 * What the TS spine binary declares as any backend would —
 * `ts_default_capabilities` with every `MountFlag` stated, all `true`: `ws`
 * (the binary mounts `/api/ws` through `create_app_server`'s `ws_endpoints`),
 * `cell_crud` + `cell_relations` (`full_spine_mount` live-mounts the full cell
 * surface over the `fuz_cell` namespace), `fact_serving` (the cell-gated serve
 * route, the `fuz_facts` namespace and `_testing_put_fact`),
 * `fact_serving_admin_hash` (the admin bare-hash route), `sse`
 * (the binary wires `audit_log_sse`), `ready` (the binary live-mounts the
 * `/ready` deploy gate in `build_spine_app`), `peer_request` (the backend
 * WS transport's `request_connection` path drives server→client `peer/ping`),
 * `ws_account_actions` (the binary mounts its full action set on `/api/ws`,
 * the account actions among them), `ws_role_gated` (the binary mounts the
 * role-gated WS endpoint at `SPINE_ROLE_GATED_WS_PATH`), and every
 * `CONSUMER_TESTING_BACKDOOR_METHODS` entry as `testing_backdoors`
 * (`full_spine_mount` mounts them all, on `/api/rpc` and `/api/ws`). The Node
 * binary's; `ws_refusal_body` stays `false`, as `@hono/node-server` drops a
 * refused upgrade's body.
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
 * Capabilities for the TS spine binary — its declared ones with every
 * reference policy `true` (`to_reference_spine_capabilities`):
 * `cell_gated_create` (`full_spine_mount` mounts the
 * `test_cell_gated_create_authorize` policy), `rooms` and `presence`
 * (`full_spine_mount` mounts the room and presence verbs on its WS endpoints
 * with `create_test_room_authorize` and `create_test_presence_authorize`),
 * and the reference-spine backdoors beside them.
 */
const ts_spine_capabilities: BackendCapabilities = to_reference_spine_capabilities(
	ts_spine_declared_capabilities
);

/**
 * What the **Bun** spine binary declares — the Node binary's with
 * `ws_handshake_pipelining: false`, `ws_refusal_body: true` (`Bun.serve`
 * sends a refused upgrade's response as built) and no
 * `ws_upgrade_runtime_refusals` (the host gate answers an empty `Host`).
 *
 * `Bun.serve` answers `400` to an upgrade request that carries WebSocket
 * frames in the same TCP write when the handler upgrades after an await that
 * yields to the event loop — a timer, I/O; the spine's does, behind the auth
 * middleware's database reads — so the WS suite's frames-with-the-handshake
 * case has nothing to drive there (observed on Bun 1.4.3; an upgrade made
 * synchronously in `fetch`, or after an await that settles in the same
 * microtask run, takes the frames).
 */
const ts_spine_bun_declared_capabilities: ConsumerCapabilities = Object.freeze({
	...ts_spine_declared_capabilities,
	ws_handshake_pipelining: false,
	ws_refusal_body: true,
	ws_upgrade_runtime_refusals: Object.freeze([])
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

export interface TsSpineBackendConfigOptions {
	/** Listening port. Defaults per runtime (`1178` Node, `1180` Bun). */
	readonly port?: number;
	/** Database URL. Default `'memory://'` (in-memory pglet). */
	readonly database_url?: string;
	/**
	 * Backend name — labels the spawn in errors and logs, and names its
	 * directory under `os.tmpdir()` (`default_test_backend_paths`, namespaced
	 * by the running repo). Defaults per runtime (`ts_spine_node`,
	 * `ts_spine_bun`). Give each
	 * backend spawned alongside another of its runtime its own name, so their
	 * bootstrap and daemon-token files don't collide.
	 */
	readonly name?: string;
	/**
	 * Enable the per-IP + per-account login rate limiters on the spawned binary
	 * (`FUZ_LOGIN_RATE_LIMIT_ENABLED=true`). Off by default — the standard cross
	 * suites fire many loopback logins a live limiter would 429. Set `true` only
	 * for the dedicated login-security cross project (`global_setup_login_security.ts`),
	 * which drives the 429 + `Retry-After` path and XFF-keyed bucketing over the
	 * wire (`login_security.ts`). The binary always wires `trusted_proxies` for
	 * `127.0.0.1`/`::1`, so the limiter keys on the resolved `X-Forwarded-For`
	 * client IP. Mirrors `SpineStubBackendConfigOptions.enable_login_rate_limit`.
	 */
	readonly enable_login_rate_limit?: boolean;
	/**
	 * Enable the action rate limiters (`FUZ_ACTION_RATE_LIMIT_ENABLED=true`) —
	 * one per-IP and one per-account limiter shared by the RPC and WS
	 * endpoints. Off by default, like `enable_login_rate_limit`; set only for
	 * the dedicated security cross project, which drives them through
	 * `ws_action_rate_limit.ts`. Mirrors `SpineStubBackendConfigOptions.enable_action_rate_limit`.
	 */
	readonly enable_action_rate_limit?: boolean;
	/**
	 * Replace every action limiter's `max_attempts` — IP, account and mutation
	 * (`FUZ_ACTION_RATE_LIMIT_MAX_ATTEMPTS`) so a suite reaches the cap in a few
	 * calls. Requires `enable_action_rate_limit` — the binary refuses to boot
	 * otherwise. Mirrors `SpineStubBackendConfigOptions.action_rate_limit_max_attempts`.
	 */
	readonly action_rate_limit_max_attempts?: number;
	/**
	 * Put a per-method budget of this many attempts on
	 * `ACTION_METHOD_RATE_LIMIT_METHOD` (`FUZ_ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS`),
	 * stacked on its class limiter. Requires `enable_action_rate_limit` — the
	 * binary refuses to boot otherwise. Mirrors
	 * `SpineStubBackendConfigOptions.action_method_rate_limit_max_attempts`.
	 */
	readonly action_method_rate_limit_max_attempts?: number;
	/**
	 * Replace the audit stream's keep-alive interval
	 * (`FUZ_AUDIT_SSE_KEEP_ALIVE_MS`), so a suite sees keep-alives without
	 * waiting out the 15 s default. Mirrors
	 * `SpineStubBackendConfigOptions.audit_sse_keep_alive_ms`.
	 */
	readonly audit_sse_keep_alive_ms?: number;
	/**
	 * Replace the WS endpoints' receive timeout (`FUZ_WS_RECEIVE_TIMEOUT_MS`),
	 * so a suite sees a silent socket closed without waiting out the 60 s
	 * default. Mirrors `SpineStubBackendConfigOptions.ws_receive_timeout_ms`.
	 */
	readonly ws_receive_timeout_ms?: number;
	/**
	 * Replace the request pool checkout bound (`FUZ_DB_CHECKOUT_TIMEOUT_MS`).
	 * Postgres only — over `memory://` the binary warns and runs unbounded.
	 * Mirrors `SpineStubBackendConfigOptions.db_checkout_timeout_ms`.
	 */
	readonly db_checkout_timeout_ms?: number;
	/**
	 * Replace the audit write pool checkout bound
	 * (`FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS`), Postgres only. Mirrors
	 * `SpineStubBackendConfigOptions.db_audit_checkout_timeout_ms`.
	 */
	readonly db_audit_checkout_timeout_ms?: number;
}

/**
 * `extra_env` carrying the login-rate-limit toggle when enabled. The TS binary
 * reads `FUZ_LOGIN_RATE_LIMIT_ENABLED` directly (a test-only flag, not in
 * `BaseServerEnv`); the same env-var name the Rust spine-stub reads, so one
 * backend-config option drives both impls.
 */
const login_rate_limit_env = (enable: boolean | undefined): Record<string, string> =>
	enable ? { [LOGIN_RATE_LIMIT_ENABLED_ENV]: 'true' } : {};

/**
 * `BackendConfig` for the Node TS spine binary — spawned on plain Node (type
 * stripping, with the `development` condition the testing modules assert),
 * not under `gro run`: gro's CLI passes a SIGTERM on to the task's process
 * but then dies by the signal itself, without waiting for the server's exit
 * code, so teardown — which holds the spawned process to exit `0` — would see
 * a signal exit whatever the shutdown exited with.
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
