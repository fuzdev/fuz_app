/**
 * The vitest project factory for cross-backend integration suites.
 *
 * A project runs the consumer's `*.cross.test.ts` files, usually against the
 * backend its `globalSetup` spawned. `create_cross_backend_global_setup` picks
 * the `BackendConfig` to spawn by the project's `name`.
 *
 * A consumer's `vite.config.ts` puts the results in `test.projects`:
 *
 * ```ts
 * const GLOBAL_SETUP = './src/test/cross_backend/global_setup.ts';
 * const cross_backend_projects = cross_backend_enabled()
 *   ? [
 *       make_cross_backend_project({name: 'cross_backend_ts_node', global_setup: GLOBAL_SETUP}),
 *       make_cross_backend_project({name: 'cross_backend_rust', global_setup: GLOBAL_SETUP}),
 *     ]
 *   : [];
 * ```
 *
 * This module imports nothing, `assert_dev_env.ts` included: it runs at vite
 * **config** time, in production builds too, where the DEV guard would throw.
 *
 * @module
 */

/** The env var that turns the cross-backend projects on, read by `cross_backend_enabled`. */
export const FUZ_TEST_CROSS_BACKEND_ENV = 'FUZ_TEST_CROSS_BACKEND';

/**
 * Whether the cross-backend projects run: `FUZ_TEST_CROSS_BACKEND` is `1`.
 * Unset, empty or `0` is off.
 *
 * @throws Error naming the value when it is anything else, `true` included
 */
export const cross_backend_enabled = (
	env: Readonly<Record<string, string | undefined>> = process.env
): boolean => {
	const value = env[FUZ_TEST_CROSS_BACKEND_ENV];
	if (value === '1') return true;
	if (value === undefined || value === '' || value === '0') return false;
	throw new Error(
		`${FUZ_TEST_CROSS_BACKEND_ENV} must be '1' to run the cross-backend projects, or unset, '' or '0' — got '${value}'`
	);
};

const DEFAULT_INCLUDE: ReadonlyArray<string> = ['src/test/cross_backend/*.cross.test.ts'];

/** After fuz_app's own unit (1) and db (2) projects. */
const DEFAULT_GROUP_ORDER = 3;

/**
 * Per-test timeout in milliseconds. Most cases begin with a `_testing_reset`
 * over a real socket (empty and reseed the auth tables), which can outlast
 * vitest's 5 s default on a loaded machine. A hung socket still fails the run.
 */
const TEST_TIMEOUT = 30_000;

/**
 * Per-hook timeout in milliseconds. A `beforeAll` here builds fixtures over the
 * same socket, so hooks get a test's budget rather than vitest's 10 s default.
 */
const HOOK_TIMEOUT = 30_000;

export interface CrossBackendProjectOptions {
	/**
	 * The vitest project name. `create_cross_backend_global_setup` derives the
	 * backend's name from it, by default stripping `cross_backend_` and then an
	 * optional `ts_`: `cross_backend_rust` → `rust`, `cross_backend_ts_node` →
	 * `node`.
	 */
	readonly name: string;
	/**
	 * The consumer's vitest `globalSetup` module, relative to the consumer's repo
	 * root (`'./src/test/cross_backend/global_setup.ts'`). Its default export is
	 * the setup, such as what `create_cross_backend_global_setup` returns, or
	 * `create_dual_spawn_global_setup` for a project over two backends.
	 */
	readonly global_setup: string;
	/**
	 * The project's test-file globs. The project extends the root config, and
	 * vitest adds a root `test.include` to these, so set `include` on the other
	 * projects and not at the root.
	 *
	 * @default ['src/test/cross_backend/*.cross.test.ts']
	 */
	readonly include?: ReadonlyArray<string>;
	/**
	 * Globs to leave out of `include`, such as a backend-specific variant file. A
	 * root `test.exclude` is added to these.
	 *
	 * @default []
	 */
	readonly exclude?: ReadonlyArray<string>;
	/**
	 * vitest's `sequence.groupOrder`; lower groups run first.
	 *
	 * @default 3
	 */
	readonly group_order?: number;
}

/**
 * One cross-backend vitest project's config, an entry for `test.projects` in the
 * consumer's `vite.config.ts`. Its files run one at a time, since they share the
 * spawned backend, and its test and hook timeouts are 30 s.
 */
export const make_cross_backend_project = ({
	name,
	global_setup,
	include = DEFAULT_INCLUDE,
	exclude = [],
	group_order = DEFAULT_GROUP_ORDER
}: CrossBackendProjectOptions): {
	extends: true;
	test: {
		name: string;
		include: Array<string>;
		exclude: Array<string>;
		globalSetup: Array<string>;
		isolate: false;
		fileParallelism: false;
		sequence: { groupOrder: number };
		testTimeout: number;
		hookTimeout: number;
	};
} => ({
	extends: true,
	test: {
		name,
		include: [...include],
		exclude: [...exclude],
		globalSetup: [global_setup],
		isolate: false,
		fileParallelism: false,
		sequence: { groupOrder: group_order },
		testTimeout: TEST_TIMEOUT,
		hookTimeout: HOOK_TIMEOUT
	}
});
