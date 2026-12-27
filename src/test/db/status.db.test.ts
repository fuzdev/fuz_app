/**
 * Tests for `query_db_status`'s migration divergence detection.
 *
 * The reader is the twin of the Rust `fuz_db::status` reader; these pin the
 * name-prefix and checksum verify (the runner's boot checks) so a divergent bootstrap
 * history reports `DIVERGED` rather than `up-to-date`.
 *
 * @module
 */

import { describe, assert, test, beforeAll, beforeEach, afterAll } from 'vitest';

import { Db, no_nested_transaction } from '#lib/db/db.ts';
import {
	migration_checksum,
	query_schema_version_has_checksum,
	run_migrations,
	type MigrationNamespace
} from '#lib/db/migrate.ts';
import { query_db_status, format_db_status } from '#lib/db/status.ts';
import { create_default_db_factory, reset_public_schema } from '#lib/testing/db.ts';
import { create_describe_postgres_only } from '../db_fixture.ts';
import { named, seed_applied_row } from './migration_test_helpers.ts';

const noop_init = async (_db: Db): Promise<void> => {};
const factory = create_default_db_factory(noop_init);
let db: Db;

beforeAll(async () => {
	db = await factory.create();
});

afterAll(async () => {
	await factory.close(db);
});

beforeEach(async () => {
	await reset_public_schema(db);
	// `run_migrations` always creates the new-shape `schema_version` tracker
	// before its namespace loop; an empty namespace creates the table with no
	// rows so the tests below can seed divergent histories directly.
	await run_migrations(db, [{ namespace: '_init', migrations: [] }]);
});

describe('query_db_status name-divergence detection', () => {
	test('name mismatch at position 0 → DIVERGED, up_to_date false', async () => {
		// The live case: a DB bootstrapped as `cell_v0` against code that now
		// declares the descriptive `full_cell_schema`.
		await seed_applied_row(db, 'fuz_cell', 'cell_v0', 0);
		const ns: MigrationNamespace = {
			namespace: 'fuz_cell',
			migrations: [named('full_cell_schema')]
		};

		const status = await query_db_status(db, [ns]);
		const m = status.migrations.find((x) => x.namespace === 'fuz_cell')!;

		assert.strictEqual(m.up_to_date, false);
		assert.deepStrictEqual(m.divergence, {
			kind: 'name_mismatch',
			position: 0,
			applied: 'cell_v0',
			expected: 'full_cell_schema'
		});
		assert.deepStrictEqual(m.pending_names, []);

		// `format_db_status` renders DIVERGED with the detail, not up-to-date
		const formatted = format_db_status(status);
		assert.ok(formatted.includes('    fuz_cell  DIVERGED     1/1  latest: cell_v0\n'), formatted);
		assert.ok(
			formatted.includes(
				'diverged: position 0: database has `cell_v0`, code has `full_cell_schema`'
			),
			formatted
		);
		assert.ok(!formatted.includes('up-to-date'), formatted);
	});

	test('name mismatch with applied.length === code.length (overlap-end) → DIVERGED', async () => {
		// The prefix-only model's bug: same count, the last name differs. The old
		// `up_to_date = applied.length === code.length` short-circuit reported this
		// healthy; the name verify must catch it.
		await seed_applied_row(db, 'eq_ns', 'm0', 0);
		await seed_applied_row(db, 'eq_ns', 'wrong_at_end', 1);
		const ns: MigrationNamespace = {
			namespace: 'eq_ns',
			migrations: [named('m0'), named('m1')]
		};

		const status = await query_db_status(db, [ns]);
		const m = status.migrations.find((x) => x.namespace === 'eq_ns')!;

		assert.strictEqual(m.up_to_date, false);
		assert.deepStrictEqual(m.divergence, {
			kind: 'name_mismatch',
			position: 1,
			applied: 'wrong_at_end',
			expected: 'm1'
		});
		assert.deepStrictEqual(m.pending_names, []);
	});

	test('binary older: applied longer than code → binary_older divergence', async () => {
		await seed_applied_row(db, 'older_ns', 'm0', 0);
		await seed_applied_row(db, 'older_ns', 'm1', 1);
		await seed_applied_row(db, 'older_ns', 'm2_unknown', 2);
		const ns: MigrationNamespace = {
			namespace: 'older_ns',
			migrations: [named('m0'), named('m1')]
		};

		const status = await query_db_status(db, [ns]);
		const m = status.migrations.find((x) => x.namespace === 'older_ns')!;

		assert.strictEqual(m.up_to_date, false);
		assert.deepStrictEqual(m.divergence, { kind: 'binary_older', applied: 3, declared: 2 });
		assert.deepStrictEqual(m.pending_names, []);

		// the denominator is the declared count (2), not applied + pending (3)
		const formatted = format_db_status(status);
		assert.ok(
			formatted.includes('    older_ns  DIVERGED     3/2  latest: m2_unknown\n'),
			formatted
		);
		assert.ok(formatted.includes('binary older than database'), formatted);
	});

	test('non-diverging full prefix → up_to_date, no divergence', async () => {
		await seed_applied_row(db, 'clean_ns', 'm0', 0);
		await seed_applied_row(db, 'clean_ns', 'm1', 1);
		const ns: MigrationNamespace = {
			namespace: 'clean_ns',
			migrations: [named('m0'), named('m1')]
		};

		const status = await query_db_status(db, [ns]);
		const m = status.migrations.find((x) => x.namespace === 'clean_ns')!;

		assert.strictEqual(m.up_to_date, true);
		assert.strictEqual(m.divergence, undefined);
		assert.deepStrictEqual(m.pending_names, []);

		const formatted = format_db_status(status);
		assert.ok(formatted.includes('    clean_ns  up-to-date   2/2  latest: m1\n'), formatted);
	});

	test('per-namespace independence: clean + diverged in one report', async () => {
		// The live forge shape: auth clean, cell name-diverged. Divergence is
		// computed per namespace — a diverged namespace must not taint a clean
		// sibling, and one report renders both states.
		await seed_applied_row(db, 'clean_auth', 'full_auth_schema', 0);
		await seed_applied_row(db, 'diverged_cell', 'cell_v0', 0);
		const namespaces: Array<MigrationNamespace> = [
			{ namespace: 'clean_auth', migrations: [named('full_auth_schema')] },
			{ namespace: 'diverged_cell', migrations: [named('full_cell_schema')] }
		];

		const status = await query_db_status(db, namespaces);
		const clean = status.migrations.find((x) => x.namespace === 'clean_auth')!;
		const diverged = status.migrations.find((x) => x.namespace === 'diverged_cell')!;

		assert.strictEqual(clean.up_to_date, true);
		assert.strictEqual(clean.divergence, undefined);
		assert.strictEqual(diverged.up_to_date, false);
		assert.deepStrictEqual(diverged.divergence, {
			kind: 'name_mismatch',
			position: 0,
			applied: 'cell_v0',
			expected: 'full_cell_schema'
		});

		const formatted = format_db_status(status);
		assert.ok(
			formatted.includes('    clean_auth     up-to-date   1/1  latest: full_auth_schema\n'),
			formatted
		);
		assert.ok(
			formatted.includes('    diverged_cell  DIVERGED     1/1  latest: cell_v0\n'),
			formatted
		);
	});

	test('non-diverging partial prefix → not up_to_date, pending tail, no divergence', async () => {
		await seed_applied_row(db, 'partial_ns', 'm0', 0);
		const ns: MigrationNamespace = {
			namespace: 'partial_ns',
			migrations: [named('m0'), named('m1')]
		};

		const status = await query_db_status(db, [ns]);
		const m = status.migrations.find((x) => x.namespace === 'partial_ns')!;

		assert.strictEqual(m.up_to_date, false);
		assert.strictEqual(m.divergence, undefined);
		assert.deepStrictEqual(m.applied_names, ['m0']);
		assert.deepStrictEqual(m.pending_names, ['m1']);

		const formatted = format_db_status(status);
		assert.strictEqual(
			formatted.slice(formatted.indexOf('  migrations:\n')),
			'  migrations:\n    partial_ns  PENDING 1    1/2  latest: m0\n                  pending: m1\n'
		);
	});
});

describe('query_db_status checksums', () => {
	const ran = [named('m0'), named('m1')];
	const edited = [named('m0'), { name: 'm1', sql: 'SELECT 1 -- edited' }];
	const mismatch = {
		position: 1,
		name: 'm1',
		applied: migration_checksum('SELECT 1'),
		expected: migration_checksum('SELECT 1 -- edited')
	};

	test('an edited entry diverges an append-only namespace', async () => {
		await run_migrations(db, [{ namespace: 'sum_ns', migrations: ran }]);
		const status = await query_db_status(db, [{ namespace: 'sum_ns', migrations: edited }]);
		const m = status.migrations[0]!;
		assert.strictEqual(m.up_to_date, false);
		assert.deepStrictEqual(m.divergence, { kind: 'checksum_mismatch', ...mismatch });
		assert.deepStrictEqual(m.edited, []);
		assert.include(format_db_status(status), 'sum_ns  DIVERGED     2/2');
	});

	test('an editable namespace stays up to date and lists the edit', async () => {
		await run_migrations(db, [{ namespace: 'sum_ns', migrations: ran, editable: true }]);
		const status = await query_db_status(db, [
			{ namespace: 'sum_ns', migrations: edited, editable: true }
		]);
		const m = status.migrations[0]!;
		assert.strictEqual(m.up_to_date, true);
		assert.strictEqual(m.divergence, undefined);
		assert.deepStrictEqual(m.edited, [mismatch]);
	});

	test('a name mismatch is reported ahead of a checksum one', async () => {
		await run_migrations(db, [{ namespace: 'sum_ns', migrations: ran }]);
		const status = await query_db_status(db, [
			{ namespace: 'sum_ns', migrations: [named('m0', 'SELECT 2'), named('renamed')] }
		]);
		assert.strictEqual(status.migrations[0]!.divergence?.kind, 'name_mismatch');
	});

	test('a tracker without the column reads, and is left without it', async () => {
		await run_migrations(db, [{ namespace: 'sum_ns', migrations: ran }]);
		await db.query('ALTER TABLE schema_version DROP COLUMN checksum');
		const status = await query_db_status(db, [{ namespace: 'sum_ns', migrations: edited }]);
		assert.strictEqual(status.connected, true);
		assert.strictEqual(status.migrations[0]!.up_to_date, true);
		assert.isFalse(await query_schema_version_has_checksum(db));
	});
});

describe('query_db_status connectivity and tables', () => {
	test('connectivity failure → connected false with the error message', async () => {
		// The connectivity probe (`SELECT 1`) throwing is the not-connected signal;
		// a throwing client stub drives it without tearing down the shared database.
		const failing_db = new Db({
			client: {
				query: () => {
					throw new Error('connection refused');
				}
			},
			transaction: no_nested_transaction
		});

		const status = await query_db_status(failing_db);

		assert.strictEqual(status.connected, false);
		assert.strictEqual(status.error, 'connection refused');
		assert.strictEqual(status.table_count, 0);
		assert.deepStrictEqual(status.tables, []);
		assert.deepStrictEqual(status.migrations, []);
	});

	test('connected: lists public tables with row counts', async () => {
		await db.query('CREATE TABLE widget (id INT)');
		await db.query('INSERT INTO widget (id) VALUES (1), (2), (3)');

		const status = await query_db_status(db);

		assert.strictEqual(status.connected, true);
		assert.strictEqual(status.table_count, status.tables.length);
		const widget = status.tables.find((t) => t.name === 'widget')!;
		assert.strictEqual(widget.row_count, 3);
		// the `schema_version` tracker (created in beforeEach) is listed too
		assert.ok(
			status.tables.some((t) => t.name === 'schema_version'),
			'schema_version listed'
		);
	});

	test('counts a table whose name holds a double quote', async () => {
		await db.query('CREATE TABLE "odd""name" (id INT)');
		await db.query('INSERT INTO "odd""name" (id) VALUES (1), (2)');

		const status = await query_db_status(db);

		assert.strictEqual(status.tables.find((t) => t.name === 'odd"name')?.row_count, 2);
	});

	test('no namespaces passed → migrations empty', async () => {
		const status = await query_db_status(db);
		assert.deepStrictEqual(status.migrations, []);
	});
});

create_describe_postgres_only([])('query_db_status on Postgres', (get_db) => {
	test("counts the public table a catalog's of the same name shadows", async () => {
		// a bare name reads `pg_catalog` first, whatever the `search_path`
		await get_db().query('CREATE TABLE public.pg_am (id INT)');
		await get_db().query('INSERT INTO public.pg_am (id) VALUES (1)');

		const status = await query_db_status(get_db());

		assert.strictEqual(status.tables.find((t) => t.name === 'pg_am')?.row_count, 1);
	});
});

describe('query_db_status tracker absence', () => {
	test('no schema_version table → namespaces report nothing applied yet', async () => {
		await db.query('DROP TABLE schema_version');
		const ns: MigrationNamespace = { namespace: 'fresh', migrations: [named('m0'), named('m1')] };

		const status = await query_db_status(db, [ns]);
		const m = status.migrations.find((x) => x.namespace === 'fresh')!;

		assert.deepStrictEqual(m.applied_names, []);
		assert.deepStrictEqual(m.pending_names, ['m0', 'm1']);
		assert.strictEqual(m.up_to_date, false);
		assert.strictEqual(m.divergence, undefined);
		assert.ok(
			format_db_status(status).endsWith(
				'  migrations:\n    fresh  PENDING 2    0/2  latest: (none)\n             pending: m0, m1\n'
			)
		);
	});
});
