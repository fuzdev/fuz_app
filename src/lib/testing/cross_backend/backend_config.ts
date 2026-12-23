import '../assert_dev_env.ts';

/**
 * The configuration of a spawnable test backend: what `spawn_backend` launches,
 * and what the cross suites need to reach it.
 *
 * Most configs are made by a family builder (`make_default_ts_backend_config`,
 * `make_default_rust_backend_config`), which fills in the standard paths, the env
 * baseline, the bootstrap and the log. fuz_app's own presets are in
 * `testing/cross_backend/ts_spine_backend_config.ts` and
 * `testing/cross_backend/rust_spine_stub_backend_config.ts`.
 *
 * @module
 */

import type { BackendCapabilities } from './capabilities.ts';
import type { BackendLogConfig } from './backend_log.ts';

/**
 * The keeper bootstrap of a test backend, and where its daemon token is read.
 *
 * `spawn_backend` doesn't bootstrap: `bootstrap` posts `token`, `username` and
 * `password` to `BackendConfig.bootstrap_path`.
 */
export interface BackendBootstrapConfig {
	/** Path the binary reads for the bootstrap token (env: `FUZ_BOOTSTRAP_TOKEN_PATH`). */
	readonly token_path: string;
	/** Token text written to `token_path` before spawn. */
	readonly token: string;
	readonly username: string;
	readonly password: string;
	/**
	 * Path the binary writes its daemon token to on each boot, as JSON
	 * `{token: string}`. `spawn_backend` deletes the file before it spawns, so a
	 * token a previous run left is never read, and puts the one it reads on
	 * `BackendHandle.daemon_token`.
	 */
	readonly daemon_token_path: string;
}

/** One spawnable test backend, launched by `spawn_backend`. */
export interface BackendConfig {
	/** Diagnostic label (`"ts_spine_node"`, `"rust"`, `"spine_stub"`). Surfaces in test output. */
	readonly name: string;
	/** The command and its arguments. The command is a path, or a name looked up on `PATH`. */
	readonly start_command: ReadonlyArray<string>;
	/** Base URL for HTTP requests, including port (e.g. `http://localhost:8788`). */
	readonly base_url: string;
	/** JSON-RPC endpoint mount point, e.g. `/api/rpc`. */
	readonly rpc_path: string;
	/** WebSocket endpoint mount point, e.g. `/api/ws`. */
	readonly ws_path: string;
	/**
	 * Mount point of the audit-log SSE stream, which a backend declaring
	 * `capabilities.sse` serves. The suites use the default when it is omitted.
	 *
	 * @default SPINE_SSE_PATH
	 */
	readonly sse_path?: string;
	/** Readiness probe path, e.g. `/health`. `spawn_backend` polls it until it answers 2xx. */
	readonly health_path: string;
	/** Bootstrap `POST` path, e.g. `/api/account/bootstrap`. */
	readonly bootstrap_path: string;
	/**
	 * Session cookie name the backend issues, e.g. `__Host-fuz_session`. It must
	 * be the name the backend's server is assembled with: the harness finds and
	 * sends session cookies by it.
	 */
	readonly cookie_name: string;
	/** How long to wait for the health probe (ms) before giving up. */
	readonly startup_timeout_ms: number;
	/**
	 * Env vars for the child, merged over this process's.
	 *
	 * They must point the binary at the files in `bootstrap`: the bootstrap
	 * token's path, and the var naming where it writes its daemon token (the
	 * family builders' `daemon_token_dir_env`). They must also allow the two
	 * origins the suites send by default, `base_url` and `TEST_ORIGIN`, in the
	 * binary's allowed-origins var. On the spines that is `FUZ_ALLOWED_ORIGINS`,
	 * where a wildcard such as `http://localhost:*` boots only with
	 * `FUZ_ALLOW_ORIGIN_WILDCARDS=true`.
	 */
	readonly env: Readonly<Record<string, string>>;
	readonly bootstrap: BackendBootstrapConfig;
	/**
	 * What the backend supports, which decides the cases a suite runs
	 * (`testing/cross_backend/capabilities.ts`).
	 */
	readonly capabilities: BackendCapabilities;
	/**
	 * Where `spawn_backend` tees the child's stdout and stderr, and the error
	 * lines it may log — teardown fails on any other
	 * (`testing/cross_backend/backend_log.ts`). The family builders set it under
	 * the backend's temp root. Omitted, the output goes to no file and its error
	 * lines aren't checked.
	 */
	readonly log?: BackendLogConfig;
}
