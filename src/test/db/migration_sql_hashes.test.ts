/**
 * Holds every spine migration's SQL text to its BLAKE3 hash in
 * `migration_sql_hashes.json`, a file the Rust spine keeps a copy of and holds
 * its own texts to. The two spines run one text per migration, so an edit made
 * on one side alone fails that side's own tests, with no checkout of the other
 * needed (`../cross_backend/conformance_table_copies.cross.test.ts` compares the
 * files themselves when both are there).
 *
 * The hash covers the raw bytes, comments and line endings included. It is the
 * checksum the runner records (`migration_checksum`), so the file also holds the
 * two spines to one digest.
 *
 * @module
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assert, describe, test } from 'vitest';
import { hash_blake3 } from '@fuzdev/fuz_util/hash_blake3.ts';

import { AUTH_MIGRATION_NS } from '#lib/auth/migrations.ts';
import { CELL_MIGRATION_NS } from '#lib/db/cell_migrations.ts';
import { FACT_MIGRATION_NS } from '#lib/db/fact_migrations.ts';
import { migration_checksum, reserved_migration_namespaces } from '#lib/db/migrate.ts';

import migration_sql_hashes from './migration_sql_hashes.json' with { type: 'json' };
import { MIGRATION_SQL_SOURCES } from './migration_sql_sources.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const NAMESPACES = [AUTH_MIGRATION_NS, CELL_MIGRATION_NS, FACT_MIGRATION_NS];

const HINT =
	'a migration text both spines run changed: a released `fuz_auth` or `fuz_facts` entry never changes ' +
	'(docs/migrations.md); for a new entry, or the editable `fuz_cell` one, put its hash in ' +
	'src/test/db/migration_sql_hashes.json and copy that file and the `.sql` file to the Rust spine';

describe('migration SQL hashes', () => {
	test('the hashes cover every reserved namespace', () => {
		const expected = [...reserved_migration_namespaces];
		assert.deepStrictEqual(Object.keys(migration_sql_hashes), expected);
		assert.deepStrictEqual(
			MIGRATION_SQL_SOURCES.map((s) => s.namespace),
			expected
		);
		assert.deepStrictEqual(
			NAMESPACES.map((ns) => ns.namespace),
			expected
		);
	});

	describe.each(MIGRATION_SQL_SOURCES)('$namespace', ({ namespace, dir }) => {
		const hashes = Object.entries(
			(migration_sql_hashes as Record<string, Record<string, string>>)[namespace]!
		);
		const { migrations } = NAMESPACES.find((ns) => ns.namespace === namespace)!;

		test('the text the chain runs, in order', () => {
			assert.deepStrictEqual(
				migrations.map((m) => [m.name, migration_checksum(m.sql)]),
				hashes,
				HINT
			);
		});

		test('the files on disk, with none left out of the chain', () => {
			const files = readdirSync(ROOT + dir).sort();
			assert.deepStrictEqual(
				files.map((file) => [file, hash_blake3(readFileSync(`${ROOT}${dir}/${file}`))]),
				hashes.map(([name, hash]) => [`${name}.sql`, hash]).sort(([a], [b]) => (a! < b! ? -1 : 1)),
				HINT
			);
		});
	});
});
