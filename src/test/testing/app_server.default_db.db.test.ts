/**
 * The database `create_test_app_server` creates when it is given none: closed when a later
 * step fails, and migrated by the namespaces that call passes.
 *
 * @module
 */

import { afterAll, assert, beforeAll, describe, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import type { MigrationNamespace } from '#lib/db/migrate.ts';
import {
	create_pglet_wasm_factory,
	set_default_db_factory,
	type DbFactoryBuilder
} from '#lib/testing/db.ts';
import { create_test_app_server } from '#lib/testing/app_server.ts';

const create_namespace = (table: string): MigrationNamespace => ({
	namespace: 'app_server_default_db',
	migrations: [{ name: 'v0', sql: `CREATE TABLE ${table} (id INT PRIMARY KEY)` }]
});

let previous: DbFactoryBuilder | null;
let open = 0;

// a namespace this file declares gets a factory of its own, built through this
beforeAll(() => {
	previous = set_default_db_factory((init_schema) => {
		const factory = create_pglet_wasm_factory(init_schema);
		return {
			...factory,
			create: async () => {
				const db = await factory.create();
				open++;
				return db;
			},
			close: async (db) => {
				await factory.close(db);
				open--;
			}
		};
	});
});

afterAll(() => {
	set_default_db_factory(previous);
});

describe('create_test_app_server without a db', () => {
	test('a throwing audit_factory closes the created database', async () => {
		const open_before = open;
		await assert_rejects(
			() =>
				create_test_app_server({
					migration_namespaces: [create_namespace('audit_probe')],
					audit_factory: () => {
						throw new Error('audit factory failed');
					}
				}),
			/audit factory failed/
		);
		assert.strictEqual(open, open_before);
	});

	test('two namespaces of one name each migrate their own database', async () => {
		for (const table of ['first_probe', 'second_probe']) {
			const server = await create_test_app_server({
				migration_namespaces: [create_namespace(table)]
			});
			try {
				assert.deepEqual(await server.deps.db.query(`SELECT id FROM ${table}`), []);
			} finally {
				await server.cleanup();
			}
		}
	});
});
