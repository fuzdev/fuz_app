import '../assert_dev_env.ts';

/**
 * Per-backend filesystem layout under `os.tmpdir()` for cross-process tests.
 *
 * Each backend gets a root of its own, because backends run at once, in one run
 * and across the repos on a machine, and two sharing a root would overwrite each
 * other's bootstrap and daemon tokens. A consumer adds its domain's directories
 * under the returned `root`. These functions create nothing.
 *
 * @module
 */

import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

/** The paths every cross-process test binary needs. */
export interface TestBackendPaths {
	/** The backend's own directory under `os.tmpdir()`. */
	readonly root: string;
	/**
	 * The bootstrap token file, which `spawn_backend` writes before the spawn
	 * and the binary reads as `FUZ_BOOTSTRAP_TOKEN_PATH`. Its directory holds
	 * nothing else, so a probe can take away the directory's write permission,
	 * which makes the backend's burn of the token fail, without touching the
	 * backend's other state.
	 */
	readonly bootstrap_token_path: string;
	/**
	 * The daemon token file, `{root}/run/daemon_token`. A binary given `root` as
	 * its daemon token directory writes it, and `spawn_backend` reads it.
	 * `spawn_backend` deletes it before each spawn, so a token a previous run
	 * left is never read.
	 */
	readonly daemon_token_path: string;
}

/**
 * The path layout under `os.tmpdir()/<prefix>`. `prefix` must be unique across
 * every repo that runs cross tests on the machine (e.g. `'my_app_cross_rust'`).
 * For a default derived from the backend name, use `default_test_backend_paths`.
 */
export const build_test_backend_paths = (prefix: string): TestBackendPaths => {
	const root = join(tmpdir(), prefix);
	return {
		root,
		bootstrap_token_path: join(root, 'bootstrap', 'bootstrap_token'),
		// where the Rust `init_daemon_token`, given `root`, writes it
		daemon_token_path: join(root, 'run', 'daemon_token')
	};
};

/**
 * The default per-backend tmpdir prefix: the running repo's directory name (the
 * basename of `process.cwd()`, so run the tests from the repo root) plus the
 * backend `name`, so two repos that both name a backend `'rust'` get two
 * directories. Two checkouts whose directories share a name get the same one.
 */
export const default_test_backend_prefix = (name: string): string =>
	`${basename(process.cwd())}_${name}`;

/**
 * The path layout under `default_test_backend_prefix`, which the default backend
 * builders use when given no `paths`.
 */
export const default_test_backend_paths = (name: string): TestBackendPaths =>
	build_test_backend_paths(default_test_backend_prefix(name));
