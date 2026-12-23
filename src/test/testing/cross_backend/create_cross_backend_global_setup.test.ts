/**
 * Tests for `create_cross_backend_global_setup` — the options it refuses
 * before any backend spawns, and the order a setup runs its Cargo build, its
 * database, its config factory and its spawn in.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import type { TestProject } from 'vitest/node';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	create_cross_backend_global_setup,
	type CrossBackendGlobalSetupDeps
} from '#lib/testing/cross_backend/create_cross_backend_global_setup.ts';
import type { BackendConfig } from '#lib/testing/cross_backend/backend_config.ts';
import type { BootstrappedBackendHandle } from '#lib/testing/cross_backend/setup.ts';

const unused_config = (): BackendConfig => {
	throw new Error('not built in these tests');
};

/** A config carrying only what the setup reads before the spawn. */
const stub_config = (database_url: string): BackendConfig =>
	({ name: 'stub', env: { DATABASE_URL: database_url } }) as unknown as BackendConfig;

const SPAWN_STOPPED = 'spawn stopped by the test';

/** Deps recording each call, whose spawn throws so no backend starts. */
const recording_deps = (
	calls: Array<string>,
	postgres_url?: string
): CrossBackendGlobalSetupDeps => ({
	open_test_database: async (options) => {
		calls.push(`open ${options.name} on ${options.postgres_url ?? 'pglet'}`);
		return {
			url: `postgres://test/${options.name}`,
			engine: options.postgres_url ? 'postgres' : 'pglet',
			empty: async () => undefined,
			close: async () => {
				calls.push(`close ${options.name}`);
			}
		};
	},
	bootstrap_backend: (config) => {
		calls.push(`spawn ${config.env.DATABASE_URL}`);
		return Promise.reject(new Error(SPAWN_STOPPED));
	},
	prepare_cargo_binary: (options) => calls.push(`cargo build ${options.package}`),
	postgres_url: () => postgres_url
});

const project = (name: string): TestProject => ({ name }) as unknown as TestProject;

/** Run the setup to its stopped spawn. */
const run_to_stopped_spawn = async (
	setup: (project: TestProject) => Promise<unknown>,
	name: string
): Promise<void> => {
	try {
		await setup(project(name));
		assert.fail('expected the stopped spawn');
	} catch (error) {
		assert.strictEqual(
			(error as Error).message,
			`cross backend global setup failed: ${SPAWN_STOPPED}`
		);
	}
};

const CARGO_BINARY = {
	workspace_dir: '/nonexistent/workspace',
	profile: 'cross-test',
	package: 'testing_server',
	bin: 'testingd'
};

describe('create_cross_backend_global_setup', () => {
	test('a cargo_binaries entry naming no config throws, prototype keys included', () => {
		for (const name of ['rsut', 'constructor', 'toString']) {
			assert.throws(
				() =>
					create_cross_backend_global_setup({
						configs: { rust: unused_config },
						cargo_binaries: { [name]: CARGO_BINARY }
					}),
				new RegExp(`cargo_binaries names '${name}'`)
			);
		}
	});

	test('a cargo_binaries entry builds the binary, then opens its pglet database', async () => {
		const calls: Array<string> = [];
		const setup = create_cross_backend_global_setup(
			{
				configs: { rust: stub_config, rust_proxy: stub_config },
				cargo_binaries: { rust: CARGO_BINARY, rust_proxy: CARGO_BINARY }
			},
			recording_deps(calls)
		);
		await run_to_stopped_spawn(setup, 'cross_backend_rust_proxy');
		assert.deepStrictEqual(calls, [
			'cargo build testing_server',
			'open rust_proxy on pglet',
			'spawn postgres://test/rust_proxy',
			'close rust_proxy'
		]);
	});

	test('a project deriving a prototype key finds no config', async () => {
		const setup = create_cross_backend_global_setup({ configs: { rust: unused_config } });
		try {
			await setup(project('cross_backend_constructor'));
			assert.fail('expected a throw');
		} catch (error) {
			assert.include((error as Error).message, "derived name 'constructor'");
		}
	});

	test("the selected backend's binary is built, then its database opens, then its config is built over it and spawned", async () => {
		const calls: Array<string> = [];
		const setup = create_cross_backend_global_setup(
			{
				configs: {
					rust: (database_url) => {
						calls.push(`rust config ${database_url}`);
						return stub_config(database_url);
					},
					node: (database_url) => {
						calls.push(`node config ${database_url}`);
						return stub_config(database_url);
					}
				},
				cargo_binaries: { rust: CARGO_BINARY }
			},
			recording_deps(calls)
		);
		await run_to_stopped_spawn(setup, 'cross_backend_rust');
		assert.deepStrictEqual(calls, [
			'cargo build testing_server',
			'open rust on pglet',
			'rust config postgres://test/rust',
			'spawn postgres://test/rust',
			// a failed spawn closes what was opened for it
			'close rust'
		]);
	});

	test('FUZ_TEST_POSTGRES_URL reaches the database opener', async () => {
		const calls: Array<string> = [];
		const setup = create_cross_backend_global_setup(
			{ configs: { rust: stub_config }, cargo_binaries: { rust: CARGO_BINARY } },
			recording_deps(calls, 'postgres://localhost/postgres')
		);
		await run_to_stopped_spawn(setup, 'cross_backend_rust');
		assert.deepStrictEqual(calls, [
			'cargo build testing_server',
			'open rust on postgres://localhost/postgres',
			'spawn postgres://test/rust',
			'close rust'
		]);
	});

	test('a backend cargo_binaries does not name gets memory:// and no database', async () => {
		const calls: Array<string> = [];
		const setup = create_cross_backend_global_setup(
			{ configs: { node: stub_config } },
			recording_deps(calls)
		);
		await run_to_stopped_spawn(setup, 'cross_backend_ts_node');
		assert.deepStrictEqual(calls, ['spawn memory://']);
	});

	test("a config that ignores its database's URL is refused, naming the backend, and the database closed", async () => {
		const calls: Array<string> = [];
		const setup = create_cross_backend_global_setup(
			{
				configs: { rust: () => stub_config('postgres://localhost/hardcoded') },
				cargo_binaries: { rust: CARGO_BINARY }
			},
			recording_deps(calls)
		);
		try {
			await setup(project('cross_backend_rust'));
			assert.fail('expected the refusal');
		} catch (error) {
			assert.match((error as Error).message, /backend stub's DATABASE_URL is not the database/);
		}
		assert.deepStrictEqual(calls, [
			'cargo build testing_server',
			'open rust on pglet',
			'close rust'
		]);
	});

	test('a teardown and a database close that both fail are both reported, one alone as itself', async () => {
		const run_teardown = async (
			teardown_error: Error | null,
			close_error: Error | null
		): Promise<{ error: Error; calls: Array<string> }> => {
			const calls: Array<string> = [];
			const deps = recording_deps(calls);
			const setup = create_cross_backend_global_setup(
				{ configs: { rust: stub_config }, cargo_binaries: { rust: CARGO_BINARY } },
				{
					...deps,
					open_test_database: async (options) => ({
						...(await deps.open_test_database(options)),
						close: async () => {
							calls.push('close');
							if (close_error) throw close_error;
						}
					}),
					bootstrap_backend: async (config) =>
						({
							config,
							keeper_cookies: [],
							teardown: async () => {
								calls.push('teardown');
								if (teardown_error) throw teardown_error;
							}
						}) as unknown as BootstrappedBackendHandle
				}
			);
			const teardown = await setup({
				name: 'cross_backend_rust',
				provide: () => {}
			} as unknown as TestProject);
			calls.length = 0;
			return { error: await assert_rejects(teardown), calls };
		};
		const teardown_error = new Error('exited (code=1) at teardown');
		const close_error = new Error('database close failed');

		const both = await run_teardown(teardown_error, close_error);
		assert.include(both.error.message, teardown_error.message);
		assert.include(both.error.message, close_error.message);
		assert.deepStrictEqual(both.calls, ['teardown', 'close']);

		assert.strictEqual((await run_teardown(teardown_error, null)).error, teardown_error);
		assert.strictEqual((await run_teardown(null, close_error)).error, close_error);
	});
});
