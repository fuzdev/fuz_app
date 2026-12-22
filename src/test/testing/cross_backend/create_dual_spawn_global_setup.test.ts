/**
 * Tests for `create_dual_spawn_global_setup` — what it refuses before any
 * backend spawns.
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';
import type { TestProject } from 'vitest/node';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import { create_dual_spawn_global_setup } from '#lib/testing/cross_backend/create_dual_spawn_global_setup.ts';
import type { BackendConfig } from '#lib/testing/cross_backend/backend_config.ts';
import { NO_REBUILD_ENV } from '#lib/testing/cross_backend/cargo_binary.ts';
import { FUZ_TEST_POSTGRES_URL_ENV } from '#lib/testing/db.ts';

const unused_config = (): BackendConfig => {
	throw new Error('not built in these tests');
};

describe('create_dual_spawn_global_setup', () => {
	test('both sides naming one database throws at construction', () => {
		assert.throws(
			() =>
				create_dual_spawn_global_setup({
					configs: { a: unused_config, b: unused_config },
					databases: {
						a: { name: 'parity', pglet_server: null },
						b: { name: 'parity', pglet_server: null }
					}
				}),
			/both sides name the database 'parity'/
		);
	});

	test('distinct names, or one side alone, are accepted', () => {
		create_dual_spawn_global_setup({
			configs: { a: unused_config, b: unused_config },
			databases: { a: { name: 'one', pglet_server: null }, b: { name: 'two', pglet_server: null } }
		});
		create_dual_spawn_global_setup({
			configs: { a: unused_config, b: unused_config },
			databases: { b: { name: 'one', pglet_server: null } }
		});
	});

	describe('cargo_binaries', () => {
		const CARGO_BINARY = { workspace_dir: '/nonexistent/workspace', package: 'testing_server' };
		const project = {} as unknown as TestProject;

		afterEach(() => {
			vi.unstubAllEnvs();
			vi.restoreAllMocks();
		});

		test("a side's binary is built before any config, and a failed build fails the setup", async () => {
			vi.stubEnv(NO_REBUILD_ENV, undefined);
			vi.spyOn(process.stderr, 'write').mockReturnValue(true);
			const setup = create_dual_spawn_global_setup({
				configs: { a: unused_config, b: unused_config },
				cargo_binaries: { b: CARGO_BINARY }
			});
			await assert_rejects(
				() => setup(project),
				/^dual spawn global setup failed: the Cargo workspace \/nonexistent\/workspace does not exist$/
			);
		});

		test('a missing PostgreSQL fails ahead of the build', async () => {
			vi.stubEnv(NO_REBUILD_ENV, undefined);
			vi.stubEnv(FUZ_TEST_POSTGRES_URL_ENV, undefined);
			vi.spyOn(process.stderr, 'write').mockReturnValue(true);
			const setup = create_dual_spawn_global_setup({
				configs: { a: unused_config, b: unused_config },
				databases: { a: { name: 'one', pglet_server: null } },
				cargo_binaries: { b: CARGO_BINARY }
			});
			await assert_rejects(() => setup(project), new RegExp(FUZ_TEST_POSTGRES_URL_ENV));
		});
	});
});
