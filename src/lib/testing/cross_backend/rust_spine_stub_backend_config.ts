import '../assert_dev_env.ts';

/**
 * Cross-process `BackendConfig` preset for `testing_spine_stub`, the Rust spine's
 * test binary: the spine's own surface, cells, facts, rooms, and `_testing_*`
 * actions included, with no consumer's domain on top.
 *
 * The binary lives in the `fuz` Rust workspace, not in this repo, so its path is
 * always given (`binary_path`). The error when none is given says how to build it.
 *
 * @module
 */

import { fileURLToPath } from 'node:url';

import type { BackendConfig } from './backend_config.ts';
import {
	to_reference_spine_capabilities,
	type BackendCapabilities,
	type ConsumerCapabilities
} from './capabilities.ts';
import { default_test_backend_paths } from './build_test_backend_paths.ts';
import {
	LOGIN_RATE_LIMIT_ENABLED_ENV,
	SPINE_EXPECTED_SCHEMA_URL,
	CONSUMER_TESTING_BACKDOOR_METHODS
} from './spine_surface_constants.ts';
import {
	action_rate_limit_env,
	make_default_rust_backend_config,
	rust_default_capabilities,
	timing_env
} from './default_backend_configs.ts';

/** Env var naming the prebuilt `testing_spine_stub` binary. Required when `binary_path` is omitted. */
export const RUST_SPINE_STUB_BIN_ENV = 'FUZ_TESTING_RUST_SPINE_STUB_BIN';

/**
 * Env var the stub reads for the absolute path of the committed
 * `expected_schema.json` its `/ready` gate introspects against. Pointed at the
 * **same** fixture the TS spine reads (`SPINE_EXPECTED_SCHEMA_URL`) —
 * column-presence is engine-portable, so one file is the cross-impl contract.
 */
export const RUST_SPINE_STUB_EXPECTED_SCHEMA_PATH_ENV = 'FUZ_RUST_SPINE_STUB_EXPECTED_SCHEMA_PATH';

/**
 * What the Rust `testing_spine_stub` declares as any backend would:
 * `rust_default_capabilities`, every `MountFlag` stated and all `true`, and every
 * `CONSUMER_TESTING_BACKDOOR_METHODS` entry. The binary mounts each one.
 */
const rust_spine_stub_declared_capabilities: ConsumerCapabilities = Object.freeze({
	...rust_default_capabilities,
	ws: true,
	peer_request: true,
	sse: true,
	cell_crud: true,
	cell_relations: true,
	fact_serving: true,
	fact_serving_admin_hash: true,
	ready: true,
	ws_account_actions: true,
	ws_role_gated: true,
	testing_backdoors: CONSUMER_TESTING_BACKDOOR_METHODS
});

/**
 * Capabilities for the Rust `testing_spine_stub`: its declared ones with every
 * reference policy `true` (`to_reference_spine_capabilities`). The binary's
 * policies are `TestCellGatedCreateAuthorize` on cell create and
 * `TestCellGrantStewardRevokeAuthorize` on grant revoke (`cell_gated_create`),
 * `TestRoomAuthorize` (`rooms`), and `TestPresenceAuthorize` (`presence`).
 */
const rust_spine_stub_capabilities: BackendCapabilities = to_reference_spine_capabilities(
	rust_spine_stub_declared_capabilities
);

/** The preset's default port, the same as the binary's own default (`DEFAULT_ADDR`). */
export const RUST_SPINE_STUB_DEFAULT_PORT = 1177;

/** The preset's default backend name (`SpineStubBackendConfigOptions.name`). */
export const RUST_SPINE_STUB_DEFAULT_NAME = 'spine_stub';

export interface SpineStubBackendConfigOptions {
	/** Listening port. Default `RUST_SPINE_STUB_DEFAULT_PORT`. */
	readonly port?: number;
	/**
	 * The `postgres://` URL of the database provisioned for the stub
	 * (`open_test_database`) — a `pglet_server`, or PostgreSQL.
	 */
	readonly database_url: string;
	/**
	 * Backend name — labels the spawn in errors and logs, and names its
	 * directory under `os.tmpdir()` (`default_test_backend_paths`, namespaced
	 * by the running repo), which holds the bootstrap token, the daemon token and
	 * the fact store. Default `RUST_SPINE_STUB_DEFAULT_NAME`. Give each stub
	 * spawned alongside another its own name, so those files don't collide.
	 */
	readonly name?: string;
	/**
	 * Path of the prebuilt binary. Default the `FUZ_TESTING_RUST_SPINE_STUB_BIN`
	 * env var.
	 */
	readonly binary_path?: string;
	/**
	 * Enable the stub's login rate limiters (per-IP, per-account failures, and
	 * per-account successes) and its bootstrap one
	 * (`FUZ_LOGIN_RATE_LIMIT_ENABLED=true`). Off by default, since the standard
	 * cross suites send many logins from loopback, which a live limiter would
	 * answer 429. The per-IP limiters key on the client IP that `trusted_proxies`
	 * resolves. Mirrors `TsSpineBackendConfigOptions.enable_login_rate_limit`.
	 */
	readonly enable_login_rate_limit?: boolean;
	/**
	 * Comma-separated trusted-proxy allowlist passed as `FUZ_TRUSTED_PROXIES`
	 * (e.g. `'127.0.0.1,::1'`). Unset, the stub trusts the loopback set
	 * (`127.0.0.1`, `::1`), as the TS spine binary does unconditionally, so a
	 * loopback caller's `X-Forwarded-For` names the client; `','` trusts none.
	 */
	readonly trusted_proxies?: string;
	/**
	 * Enable the action rate limiters (`FUZ_ACTION_RATE_LIMIT_ENABLED=true`): one
	 * per-IP, one per-account, and one per-account mutation limiter, shared by the
	 * RPC and WS endpoints. Off by default, like `enable_login_rate_limit`. Mirrors
	 * `TsSpineBackendConfigOptions.enable_action_rate_limit`.
	 */
	readonly enable_action_rate_limit?: boolean;
	/**
	 * Replace every action limiter's `max_attempts` — IP, account and mutation
	 * (`FUZ_ACTION_RATE_LIMIT_MAX_ATTEMPTS`) so a suite reaches the cap in a few
	 * calls. Requires `enable_action_rate_limit` — the binary refuses to boot
	 * otherwise. Mirrors `TsSpineBackendConfigOptions.action_rate_limit_max_attempts`.
	 */
	readonly action_rate_limit_max_attempts?: number;
	/**
	 * Put a per-method budget of this many attempts on
	 * `ACTION_METHOD_RATE_LIMIT_METHOD` (`FUZ_ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS`),
	 * stacked on its class limiter. Requires `enable_action_rate_limit` — the
	 * binary refuses to boot otherwise. Mirrors
	 * `TsSpineBackendConfigOptions.action_method_rate_limit_max_attempts`.
	 */
	readonly action_method_rate_limit_max_attempts?: number;
	/**
	 * Replace the audit stream's keep-alive interval, 15 s by default
	 * (`FUZ_AUDIT_SSE_KEEP_ALIVE_MS`). Mirrors
	 * `TsSpineBackendConfigOptions.audit_sse_keep_alive_ms`.
	 */
	readonly audit_sse_keep_alive_ms?: number;
	/**
	 * Replace the WS endpoints' receive timeout, 60 s by default
	 * (`FUZ_WS_RECEIVE_TIMEOUT_MS`). Mirrors `TsSpineBackendConfigOptions.ws_receive_timeout_ms`.
	 */
	readonly ws_receive_timeout_ms?: number;
	/**
	 * Replace the request pool checkout bound, 5 s by default
	 * (`FUZ_DB_CHECKOUT_TIMEOUT_MS`). Mirrors `TsSpineBackendConfigOptions.db_checkout_timeout_ms`.
	 */
	readonly db_checkout_timeout_ms?: number;
	/**
	 * Replace the audit write pool checkout bound, 30 s by default
	 * (`FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS`). Mirrors
	 * `TsSpineBackendConfigOptions.db_audit_checkout_timeout_ms`.
	 */
	readonly db_audit_checkout_timeout_ms?: number;
}

/**
 * Build the `BackendConfig` for `testing_spine_stub`. Spawns nothing, and doesn't
 * check that the binary exists.
 *
 * @throws Error when neither `binary_path` nor `FUZ_TESTING_RUST_SPINE_STUB_BIN`
 *   gives a path
 */
export const rust_spine_stub_backend_config = (
	options: SpineStubBackendConfigOptions
): BackendConfig => {
	const {
		port = RUST_SPINE_STUB_DEFAULT_PORT,
		database_url,
		binary_path = process.env[RUST_SPINE_STUB_BIN_ENV],
		enable_login_rate_limit,
		trusted_proxies,
		name = RUST_SPINE_STUB_DEFAULT_NAME
	} = options;
	if (!binary_path) {
		throw new Error(
			`rust_spine_stub_backend_config: no binary path — set ${
				RUST_SPINE_STUB_BIN_ENV
			} to a prebuilt ` +
				'`testing_spine_stub` binary (build it with `cargo build -p testing_spine_stub --profile cross-test`) ' +
				'or pass `binary_path`.'
		);
	}
	const paths = default_test_backend_paths(name);
	const config = make_default_rust_backend_config({
		name,
		port,
		// `--port` is the binary's authoritative port input; the
		// `FUZ_RUST_SPINE_STUB_PORT` env the builder also sets (via `port_env_var`)
		// is the lower-precedence fallback — both carry the same value.
		start_command: [binary_path, '--port', String(port)],
		database_url,
		capabilities: rust_spine_stub_declared_capabilities,
		port_env_var: 'FUZ_RUST_SPINE_STUB_PORT',
		rust_log: 'info,testing_spine_stub=info',
		paths,
		// The binary writes its daemon-token JSON to
		// `{FUZ_RUST_SPINE_STUB_DIR}/run/daemon_token`; the builder anchors the
		// dir to `paths.root`, which makes that `paths.daemon_token_path`, the
		// file `spawn_backend` reads after the health probe.
		daemon_token_dir_env: 'FUZ_RUST_SPINE_STUB_DIR',
		extra_env: {
			[RUST_SPINE_STUB_EXPECTED_SCHEMA_PATH_ENV]: fileURLToPath(SPINE_EXPECTED_SCHEMA_URL),
			...(enable_login_rate_limit ? { [LOGIN_RATE_LIMIT_ENABLED_ENV]: 'true' } : {}),
			...(trusted_proxies !== undefined ? { FUZ_TRUSTED_PROXIES: trusted_proxies } : {}),
			...action_rate_limit_env(options),
			...timing_env(options)
		}
	});
	return { ...config, capabilities: rust_spine_stub_capabilities };
};
