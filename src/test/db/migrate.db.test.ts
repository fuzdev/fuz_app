/**
 * Tests for the migration runner in isolation.
 *
 * Uses `create_default_db_factory` (not `describe_db`) to test runner behavior directly.
 *
 * @module
 */

import { describe, assert, test, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import type { Db } from '#lib/db/db.ts';
import {
	assert_migration_namespaces,
	baseline,
	create_spine_migration_namespace,
	migration_checksum,
	query_schema_version_has_checksum,
	reserved_migration_namespaces,
	run_migrations,
	MigrationError,
	type Migration,
	type MigrationNamespace
} from '#lib/db/migrate.ts';
import { pg_error_code } from '#lib/db/pg_error.ts';
import { create_default_db_factory, reset_public_schema } from '#lib/testing/db.ts';
import { named, seed_applied_row } from './migration_test_helpers.ts';
import { AUTH_MIGRATION_NS } from '#lib/auth/migrations.ts';
import { CELL_MIGRATION_NS } from '#lib/db/cell_migrations.ts';
import { FACT_MIGRATION_NS } from '#lib/db/fact_migrations.ts';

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
});

/** A statement every engine refuses, with SQLSTATE `42P01`. */
const FAILING_SQL = 'SELECT * FROM migrate_missing_table';

/** The table `logged` migrations write to. */
const create_run_log = async (): Promise<void> => {
	await db.query('CREATE TABLE run_log (seq SERIAL PRIMARY KEY, name TEXT NOT NULL)');
};

/** A migration that records its run in `run_log`. */
const logged = (name: string): Migration =>
	named(name, `INSERT INTO run_log (name) VALUES ('${name}')`);

/** The migrations that ran and committed, in order. */
const read_run_log = async (): Promise<Array<string>> =>
	(await db.query<{ name: string }>('SELECT name FROM run_log ORDER BY seq')).map((r) => r.name);

const table_exists = async (name: string): Promise<boolean> =>
	(await db.query('SELECT tablename FROM pg_tables WHERE tablename = $1', [name])).length > 0;

const assert_migration_error = (err: unknown): MigrationError => {
	assert.ok(err instanceof MigrationError, `expected MigrationError, got ${err}`);
	return err;
};

describe('run_migrations', () => {
	test('fresh DB runs all migrations', async () => {
		await create_run_log();
		const migrations: Array<Migration> = [logged('m0'), logged('m1')];
		const ns: MigrationNamespace = { namespace: 'fresh_ns', migrations };

		const results = await run_migrations(db, [ns]);

		assert.deepStrictEqual(await read_run_log(), ['m0', 'm1']);
		assert.strictEqual(results.length, 1);
		assert.strictEqual(results[0]!.namespace, 'fresh_ns');
		assert.deepStrictEqual(results[0]!.applied_names, ['m0', 'm1']);

		// rows recorded with sequences 0..N-1 in execution order
		const rows = await db.query<{ name: string; sequence: number }>(
			`SELECT name, sequence FROM schema_version WHERE namespace = $1 ORDER BY sequence ASC`,
			['fresh_ns']
		);
		assert.deepStrictEqual(
			rows.map((r) => [r.sequence, r.name]),
			[
				[0, 'm0'],
				[1, 'm1']
			]
		);
	});

	test('pre-existing schema skips completed migrations', async () => {
		const migrations: Array<Migration> = [
			named('skip_a', 'CREATE TABLE IF NOT EXISTS migrate_test_a (id INT)'),
			named('skip_b', 'CREATE TABLE IF NOT EXISTS migrate_test_b (id INT)')
		];
		const ns: MigrationNamespace = { namespace: 'skip_ns', migrations };

		const first = await run_migrations(db, [ns]);
		assert.strictEqual(first.length, 1);
		assert.deepStrictEqual(first[0]!.applied_names, ['skip_a', 'skip_b']);

		const second = await run_migrations(db, [ns]);
		assert.strictEqual(second.length, 0); // nothing to do
	});

	test('binary-older-than-db: applied beyond code length', async () => {
		const migrations: Array<Migration> = [named('m0'), named('m1')];
		const ns: MigrationNamespace = { namespace: 'older_ns', migrations };

		await run_migrations(db, [ns]);
		await seed_applied_row(db, 'older_ns', 'm2_unknown', 2);
		await seed_applied_row(db, 'older_ns', 'm3_unknown', 3);

		const err = assert_migration_error(await assert_rejects(() => run_migrations(db, [ns])));
		assert.strictEqual(err.kind, 'binary-older-than-db');
		assert.strictEqual(err.namespace, 'older_ns');
		assert.deepStrictEqual([...(err.unknown_names ?? [])], ['m2_unknown', 'm3_unknown']);
		assert.strictEqual(
			err.message,
			'Namespace "older_ns": database has 4 applied migrations but the code only knows 2. ' +
				'Unknown to this binary: "m2_unknown", "m3_unknown". ' +
				'Hint: run a binary that includes these migrations, ' +
				'or restore the database from a backup taken before them, ' +
				"which loses everything written since. If the code's list was shortened " +
				'(entries removed or merged), revert that instead.'
		);
	});

	test('name-divergence-at-N: applied name differs from code', async () => {
		const code_migrations: Array<Migration> = [named('m0'), named('m1'), named('m2')];
		const ns: MigrationNamespace = { namespace: 'diverge_ns', migrations: code_migrations };

		// seed applied rows where index 1 has the wrong name
		await run_migrations(db, [{ namespace: 'diverge_ns', migrations: [] }]);
		await seed_applied_row(db, 'diverge_ns', 'm0', 0);
		await seed_applied_row(db, 'diverge_ns', 'wrong_name', 1);

		const err = assert_migration_error(await assert_rejects(() => run_migrations(db, [ns])));
		assert.strictEqual(err.kind, 'name-divergence-at-N');
		assert.strictEqual(err.namespace, 'diverge_ns');
		assert.strictEqual(err.at_index, 1);
		assert.strictEqual(
			err.message,
			'Namespace "diverge_ns": applied[1].name = "wrong_name" but code[1].name = "m1". ' +
				'Hint: the migrations array was reordered or renamed (revert the source change), ' +
				'OR row 1 or earlier was deleted from the tracker (re-insert the missing row ' +
				'with a sequence value lower than the rows that follow it, or delete from row 1 ' +
				'onward to re-apply the tail, only if every body from there on is idempotent).'
		);
	});

	test('name-divergence-at-N fires when applied.length === code.length (overlap-end divergence)', async () => {
		// Lengths match but the last name disagrees — name verify must catch it
		// before the up-to-date short-circuit.
		const code_migrations: Array<Migration> = [named('m0'), named('m1')];
		const ns: MigrationNamespace = { namespace: 'eq_diverge_ns', migrations: code_migrations };

		await run_migrations(db, [{ namespace: 'eq_diverge_ns', migrations: [] }]);
		await seed_applied_row(db, 'eq_diverge_ns', 'm0', 0);
		await seed_applied_row(db, 'eq_diverge_ns', 'wrong_at_end', 1);

		const err = assert_migration_error(await assert_rejects(() => run_migrations(db, [ns])));
		assert.strictEqual(err.kind, 'name-divergence-at-N');
		assert.strictEqual(err.at_index, 1);
	});

	test('binary-older-than-db when code is empty (pre-publish-collapse footgun)', async () => {
		// The "collapse migrations into v0 for pre-release" advice (now removed
		// from the docstring) bit the project once: an in-place rewrite to a
		// shorter array against a populated tracker. Empty code is the extreme
		// case — every applied row becomes "unknown to this binary".
		await run_migrations(db, [
			{ namespace: 'collapse_ns', migrations: [named('m0'), named('m1')] }
		]);

		const empty_ns: MigrationNamespace = { namespace: 'collapse_ns', migrations: [] };
		const err = assert_migration_error(await assert_rejects(() => run_migrations(db, [empty_ns])));
		assert.strictEqual(err.kind, 'binary-older-than-db');
		assert.deepStrictEqual([...(err.unknown_names ?? [])], ['m0', 'm1']);
	});

	test('binary-older-than-db short-circuits before name-divergence-at-N (length check first)', async () => {
		// Exercises the step-3-before-step-4 ordering. A binary-older case that
		// also has a divergence in the overlap must fire `binary-older-than-db`,
		// not `name-divergence-at-N`. Locks in the design's check order.
		const code_migrations: Array<Migration> = [named('m0'), named('m1'), named('m2')];
		const ns: MigrationNamespace = { namespace: 'order_ns', migrations: code_migrations };

		await run_migrations(db, [{ namespace: 'order_ns', migrations: [] }]);
		// applied has 4 rows (> code.length=3) AND a divergence at index 1
		await seed_applied_row(db, 'order_ns', 'm0', 0);
		await seed_applied_row(db, 'order_ns', 'wrong_at_overlap', 1);
		await seed_applied_row(db, 'order_ns', 'm2', 2);
		await seed_applied_row(db, 'order_ns', 'm3_unknown', 3);

		const err = assert_migration_error(await assert_rejects(() => run_migrations(db, [ns])));
		assert.strictEqual(err.kind, 'binary-older-than-db');
		assert.deepStrictEqual([...(err.unknown_names ?? [])], ['m3_unknown']);
	});

	test('any failure rolls back the whole pending chain', async () => {
		const migrations: Array<Migration> = [
			named('rb_a', 'CREATE TABLE IF NOT EXISTS rollback_test (id INT)'),
			named('rb_b', FAILING_SQL)
		];
		const ns: MigrationNamespace = { namespace: 'rollback_ns', migrations };

		const err = assert_migration_error(await assert_rejects(() => run_migrations(db, [ns])));
		assert.strictEqual(err.kind, 'migration-failed');
		assert.strictEqual(err.at_index, 1);

		// chain-level tx: migration 0's row + DDL rolled back
		const rows = await db.query<{ name: string }>(
			'SELECT name FROM schema_version WHERE namespace = $1',
			['rollback_ns']
		);
		assert.strictEqual(rows.length, 0);

		assert.ok(!(await table_exists('rollback_test')));
	});

	test('a migration runs every statement of its sql, and a later one failing undoes them', async () => {
		const several = `
			-- a comment; with a semicolon
			CREATE TABLE several_a (id INT, note TEXT DEFAULT ';');
			CREATE TABLE several_b (id INT);
			DO $$ BEGIN
				ALTER TABLE several_b ADD CONSTRAINT several_b_id CHECK (id > 0);
			EXCEPTION WHEN duplicate_object THEN NULL;
			END $$;
			-- a tail comment
		`;
		const namespace = 'several_ns';
		const err = assert_migration_error(
			await assert_rejects(() =>
				run_migrations(db, [
					{ namespace, migrations: [named('several', `${several};${FAILING_SQL}`)] }
				])
			)
		);
		assert.strictEqual(err.kind, 'migration-failed');
		assert.ok(!(await table_exists('several_a')));

		await run_migrations(db, [{ namespace, migrations: [named('several', several)] }]);
		assert.ok(await table_exists('several_a'));
		await assert_rejects(() => db.query('INSERT INTO several_b (id) VALUES (0)'));
	});

	test('a text that cannot be split fails the migration before any of it runs', async () => {
		const err = assert_migration_error(
			await assert_rejects(() =>
				run_migrations(db, [
					{
						namespace: 'unsplit_ns',
						migrations: [named('unsplit', "CREATE TABLE unsplit_test (id INT); SELECT 'open")]
					}
				])
			)
		);
		assert.strictEqual(err.kind, 'migration-failed');
		assert.include(err.message, 'unterminated string at line 1');
		assert.ok(!(await table_exists('unsplit_test')));
	});

	test('first migration failure leaves no rows', async () => {
		const migrations: Array<Migration> = [named('first_fail', FAILING_SQL)];
		const ns: MigrationNamespace = { namespace: 'first_fail_ns', migrations };

		const err = assert_migration_error(await assert_rejects(() => run_migrations(db, [ns])));
		assert.strictEqual(err.kind, 'migration-failed');

		const rows = await db.query('SELECT name FROM schema_version WHERE namespace = $1', [
			'first_fail_ns'
		]);
		assert.strictEqual(rows.length, 0);
	});

	test('multiple namespaces tracked independently', async () => {
		const ns_a: MigrationNamespace = {
			namespace: 'multi_a',
			migrations: [named('a0'), named('a1')]
		};
		const ns_b: MigrationNamespace = {
			namespace: 'multi_b',
			migrations: [named('b0')]
		};

		const results = await run_migrations(db, [ns_a, ns_b]);

		assert.strictEqual(results.length, 2);
		assert.strictEqual(results[0]!.namespace, 'multi_a');
		assert.deepStrictEqual(results[0]!.applied_names, ['a0', 'a1']);
		assert.strictEqual(results[1]!.namespace, 'multi_b');
		assert.deepStrictEqual(results[1]!.applied_names, ['b0']);

		const rows_a = await db.query<{ name: string }>(
			'SELECT name FROM schema_version WHERE namespace = $1 ORDER BY sequence',
			['multi_a']
		);
		const rows_b = await db.query<{ name: string }>(
			'SELECT name FROM schema_version WHERE namespace = $1 ORDER BY sequence',
			['multi_b']
		);
		assert.deepStrictEqual(
			rows_a.map((r) => r.name),
			['a0', 'a1']
		);
		assert.deepStrictEqual(
			rows_b.map((r) => r.name),
			['b0']
		);
	});

	test('cross-namespace independence: earlier success commits when a later namespace fails', async () => {
		// run_migrations processes namespaces in order; each namespace's chain-tx
		// is its own transaction. A later namespace's failure must NOT roll back
		// an earlier namespace that already committed. Locks in the docstring
		// promise: "Namespaces are independent: a later namespace's failure
		// does not roll back an earlier namespace that already committed."
		const ns_first: MigrationNamespace = {
			namespace: 'cross_first',
			migrations: [named('first_0'), named('first_1')]
		};
		const ns_failing: MigrationNamespace = {
			namespace: 'cross_failing',
			migrations: [named('failing_0', FAILING_SQL)]
		};

		const err = assert_migration_error(
			await assert_rejects(() => run_migrations(db, [ns_first, ns_failing]))
		);
		assert.strictEqual(err.kind, 'migration-failed');
		assert.strictEqual(err.namespace, 'cross_failing');

		// first namespace's rows are present (its chain-tx already committed)
		const first_rows = await db.query<{ name: string }>(
			'SELECT name FROM schema_version WHERE namespace = $1 ORDER BY sequence',
			['cross_first']
		);
		assert.deepStrictEqual(
			first_rows.map((r) => r.name),
			['first_0', 'first_1']
		);

		// failing namespace's rows rolled back
		const failing_rows = await db.query('SELECT name FROM schema_version WHERE namespace = $1', [
			'cross_failing'
		]);
		assert.strictEqual(failing_rows.length, 0);
	});

	test('retry after failure re-runs the whole pending chain from prior committed state', async () => {
		await create_run_log();
		const failing_migrations: Array<Migration> = [
			named('resume_0', 'CREATE TABLE resume_test (id INT)'),
			named('resume_1', FAILING_SQL)
		];
		const ns: MigrationNamespace = { namespace: 'resume_ns', migrations: failing_migrations };

		await assert_rejects(() => run_migrations(db, [ns]));
		assert.ok(!(await table_exists('resume_test')));

		// "fix" migration 1 and re-run — migration 0 MUST re-run because the
		// prior attempt rolled back
		const fixed_migrations: Array<Migration> = [failing_migrations[0]!, logged('resume_1')];
		const fixed_ns: MigrationNamespace = { namespace: 'resume_ns', migrations: fixed_migrations };

		const results = await run_migrations(db, [fixed_ns]);

		assert.ok(await table_exists('resume_test'));
		assert.deepStrictEqual(await read_run_log(), ['resume_1']);
		assert.strictEqual(results.length, 1);
		assert.deepStrictEqual(results[0]!.applied_names, ['resume_0', 'resume_1']);
	});

	test('error wraps cause for debuggability', async () => {
		const migrations: Array<Migration> = [named('cause_0', FAILING_SQL)];
		const ns: MigrationNamespace = { namespace: 'cause_ns', migrations };

		const err = assert_migration_error(await assert_rejects(() => run_migrations(db, [ns])));
		assert.strictEqual(err.kind, 'migration-failed');
		assert.strictEqual(pg_error_code(err.cause), '42P01');
	});

	test('empty migrations array produces no result', async () => {
		const ns: MigrationNamespace = { namespace: 'empty_ns', migrations: [] };

		const results = await run_migrations(db, [ns]);

		assert.strictEqual(results.length, 0);
	});

	test('concurrent run_migrations on same namespace both succeed', async () => {
		const migrations: Array<Migration> = [
			named('conc_0', 'CREATE TABLE IF NOT EXISTS concurrent_test (id INT)')
		];
		const ns: MigrationNamespace = { namespace: 'concurrent_ns', migrations };

		// The namespace's advisory lock serializes the two chain transactions:
		// on Postgres the second session waits for the first's commit; the
		// single-connection drivers run one transaction at a time. Either way
		// the second finds the migration applied.
		const settled = await Promise.allSettled([run_migrations(db, [ns]), run_migrations(db, [ns])]);
		for (const r of settled) {
			assert.strictEqual(r.status, 'fulfilled', String(r.status === 'rejected' && r.reason));
		}

		const rows = await db.query<{ name: string }>(
			'SELECT name FROM schema_version WHERE namespace = $1',
			['concurrent_ns']
		);
		assert.strictEqual(rows.length, 1);
		assert.strictEqual(rows[0]!.name, 'conc_0');

		const tables = await db.query<{ tablename: string }>(
			"SELECT tablename FROM pg_tables WHERE tablename = 'concurrent_test'"
		);
		assert.strictEqual(tables.length, 1);
	});

	describe('repair scenarios', () => {
		test('suffix-delete: runner re-applies missing tail', async () => {
			await create_run_log();
			const migrations: Array<Migration> = [named('rep_0'), logged('rep_1')];
			const ns: MigrationNamespace = { namespace: 'suffix_del_ns', migrations };

			await run_migrations(db, [ns]);
			assert.deepStrictEqual(await read_run_log(), ['rep_1']);

			// suffix-delete the last row
			await db.query(`DELETE FROM schema_version WHERE namespace = $1 AND name = $2`, [
				'suffix_del_ns',
				'rep_1'
			]);

			// re-run: rep_1 re-applies, sequence continues from max+1
			const results = await run_migrations(db, [ns]);
			assert.deepStrictEqual(await read_run_log(), ['rep_1', 'rep_1']);
			assert.deepStrictEqual(results[0]!.applied_names, ['rep_1']);

			// tracker is whole again — and the new row's sequence is max+1 (1 in
			// this case, since the deleted row's sequence was 1)
			const rows = await db.query<{ name: string; sequence: number }>(
				'SELECT name, sequence FROM schema_version WHERE namespace = $1 ORDER BY sequence',
				['suffix_del_ns']
			);
			assert.deepStrictEqual(
				rows.map((r) => [r.sequence, r.name]),
				[
					[0, 'rep_0'],
					[1, 'rep_1']
				]
			);
		});

		test('middle-delete + manual re-INSERT below following rows: runner sees up-to-date', async () => {
			const migrations: Array<Migration> = [named('mid_0'), named('mid_1'), named('mid_2')];
			const ns: MigrationNamespace = { namespace: 'middle_del_ns', migrations };

			await run_migrations(db, [ns]);

			// middle-delete row at sequence 1 ('mid_1')
			await db.query(`DELETE FROM schema_version WHERE namespace = $1 AND name = $2`, [
				'middle_del_ns',
				'mid_1'
			]);
			// re-INSERT with a sequence value LOWER than the rows that follow it
			// (the design's prescribed repair). The sentinel sequence we pick
			// must be < 2 (the sequence of the next row, 'mid_2'), so we use 1.
			await seed_applied_row(db, 'middle_del_ns', 'mid_1', 1);

			// runner re-reads ORDER BY sequence and sees the prefix matching code
			const results = await run_migrations(db, [ns]);
			assert.strictEqual(results.length, 0);

			const rows = await db.query<{ name: string; sequence: number }>(
				'SELECT name, sequence FROM schema_version WHERE namespace = $1 ORDER BY sequence',
				['middle_del_ns']
			);
			assert.deepStrictEqual(
				rows.map((r) => r.name),
				['mid_0', 'mid_1', 'mid_2']
			);
		});

		test('sequence-gap tolerance: runner reads ORDER BY sequence and ignores absolute values', async () => {
			// Apply migrations, then re-INSERT the last row at a much higher
			// sequence value. Position-based name verify must still see it as
			// the last entry of the prefix.
			const migrations: Array<Migration> = [named('gap_0'), named('gap_1'), named('gap_2')];
			const ns: MigrationNamespace = { namespace: 'gap_ns', migrations };

			await run_migrations(db, [ns]);

			await db.query(`DELETE FROM schema_version WHERE namespace = $1 AND name = $2`, [
				'gap_ns',
				'gap_2'
			]);
			await seed_applied_row(db, 'gap_ns', 'gap_2', 1002); // big gap from 1 to 1002

			const results = await run_migrations(db, [ns]);
			assert.strictEqual(results.length, 0); // up-to-date

			// next migration (if appended) would get sequence = 1003
			const max_row = await db.query_one<{ max: number }>(
				'SELECT MAX(sequence) as max FROM schema_version WHERE namespace = $1',
				['gap_ns']
			);
			assert.strictEqual(max_row?.max, 1002);
		});
	});
});

describe('checksums', () => {
	const NS = 'sum_ns';

	const checksums = async (): Promise<Array<string | null>> =>
		(
			await db.query<{ checksum: string | null }>(
				'SELECT checksum FROM schema_version WHERE namespace = $1 ORDER BY sequence',
				[NS]
			)
		).map((r) => r.checksum);

	/** Every tracker row whole, `applied_at` included. */
	const tracker = (): Promise<Array<unknown>> =>
		db.query('SELECT * FROM schema_version ORDER BY namespace, sequence');

	const create_warn_log = (): { log: Logger; warnings: Array<string> } => {
		const warnings: Array<string> = [];
		const log = {
			debug: () => {},
			warn: (...args: Array<unknown>): void => void warnings.push(args.join(' '))
		} as unknown as Logger;
		return { log, warnings };
	};

	const ran = [named('m0'), named('m1')];
	const edited = [named('m0'), named('m1', 'SELECT 1 -- edited'), logged('m2')];
	const APPLIED = migration_checksum('SELECT 1');
	const EXPECTED = migration_checksum('SELECT 1 -- edited');
	const WARNING =
		`migration namespace "sum_ns": applied[1] ("m1") is recorded with checksum ${APPLIED} but code[1] ` +
		`has ${EXPECTED}. The entry's text changed between the build that ran it here and this one, ` +
		`so the database may not have the shape this code expects. Hint: if this build is the ` +
		`older one, run the newer; otherwise bring the database to that shape by hand, then set ` +
		`the row's checksum to the code's; a database with nothing to keep can be dropped and ` +
		`re-bootstrapped instead.`;

	test('is the BLAKE3 of the raw text', () => {
		// the BLAKE3 of no bytes, and the vector the Rust twin's test pins
		assert.strictEqual(
			migration_checksum(''),
			'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262'
		);
		assert.notStrictEqual(migration_checksum('SELECT 1\n'), APPLIED);
	});

	test("every apply records its entry's checksum", async () => {
		await create_run_log();
		await run_migrations(db, [{ namespace: NS, migrations: edited }]);
		assert.deepStrictEqual(
			await checksums(),
			edited.map((m) => migration_checksum(m.sql))
		);
	});

	test('a second boot writes nothing', async () => {
		await run_migrations(db, [{ namespace: NS, migrations: ran }]);
		const before = await tracker();
		assert.deepStrictEqual(await run_migrations(db, [{ namespace: NS, migrations: ran }]), []);
		assert.deepStrictEqual(await tracker(), before);
	});

	test('an edited entry refuses an append-only namespace before anything pending runs', async () => {
		await create_run_log();
		await run_migrations(db, [{ namespace: NS, migrations: ran }]);
		const err = assert_migration_error(
			await assert_rejects(() => run_migrations(db, [{ namespace: NS, migrations: edited }]))
		);
		assert.strictEqual(err.kind, 'checksum-mismatch');
		assert.strictEqual(err.namespace, NS);
		assert.strictEqual(err.at_index, 1);
		assert.strictEqual(
			err.message,
			`Namespace "sum_ns": applied[1] ("m1") is recorded with checksum ${APPLIED} but code[1] has ` +
				`${EXPECTED}. Hint: if this build is older than the one that ran the entry, run the ` +
				`newer; otherwise the entry was edited after this database ran it: restore its text ` +
				`and append the change as a new entry. A database with nothing to keep can be dropped ` +
				`and re-bootstrapped instead.`
		);
		assert.deepStrictEqual(await read_run_log(), []);
	});

	test('the first of several edited entries is the one reported', async () => {
		await run_migrations(db, [{ namespace: NS, migrations: ran }]);
		const err = assert_migration_error(
			await assert_rejects(() =>
				run_migrations(db, [
					{ namespace: NS, migrations: [named('m0', 'SELECT 2'), named('m1', 'SELECT 3')] }
				])
			)
		);
		assert.strictEqual(err.at_index, 0);
	});

	test('the length and the names are checked first', async () => {
		await run_migrations(db, [{ namespace: NS, migrations: ran }]);
		const renamed = [named('m0', 'SELECT 2'), named('renamed')];
		for (const [migrations, kind] of [
			[renamed, 'name-divergence-at-N'],
			[renamed.slice(0, 1), 'binary-older-than-db']
		] as const) {
			const err = assert_migration_error(
				await assert_rejects(() => run_migrations(db, [{ namespace: NS, migrations }]))
			);
			assert.strictEqual(err.kind, kind);
		}
	});

	test('an editable namespace warns once per edited entry each boot, and runs the pending tail', async () => {
		await create_run_log();
		await run_migrations(db, [{ namespace: NS, migrations: ran, editable: true }]);
		const { log, warnings } = create_warn_log();
		const ns: MigrationNamespace = { namespace: NS, migrations: edited, editable: true };
		assert.deepStrictEqual(await run_migrations(db, [ns], { log }), [
			{ namespace: NS, applied_names: ['m2'] }
		]);
		assert.deepStrictEqual(warnings, [WARNING]);
		// the edit is never recorded, so the next boot warns again
		assert.deepStrictEqual(await run_migrations(db, [ns], { log }), []);
		assert.deepStrictEqual(warnings, [WARNING, WARNING]);
		assert.deepStrictEqual((await checksums()).slice(0, 2), [APPLIED, APPLIED]);
	});

	test('without a logger the warning goes to the console', async () => {
		await run_migrations(db, [{ namespace: NS, migrations: ran, editable: true }]);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			await run_migrations(db, [{ namespace: NS, migrations: edited.slice(0, 2), editable: true }]);
			assert.deepStrictEqual(warn.mock.calls, [[WARNING]]);
		} finally {
			warn.mockRestore();
		}
	});

	test('a row without a checksum passes and is never given one', async () => {
		await run_migrations(db, [{ namespace: NS, migrations: ran }]);
		await db.query('UPDATE schema_version SET checksum = NULL WHERE name = $1', ['m1']);
		assert.deepStrictEqual(
			await run_migrations(db, [{ namespace: NS, migrations: edited.slice(0, 2) }]),
			[]
		);
		assert.deepStrictEqual(await checksums(), [APPLIED, null]);
	});

	test('a tracker created without the column gains it, its rows left without one', async () => {
		await db.query(
			`CREATE TABLE schema_version (
				namespace TEXT NOT NULL, name TEXT NOT NULL, sequence INT NOT NULL,
				applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (namespace, name))`
		);
		await seed_applied_row(db, NS, 'm0', 0);
		assert.isFalse(await query_schema_version_has_checksum(db));
		await run_migrations(db, [{ namespace: NS, migrations: ran }]);
		assert.isTrue(await query_schema_version_has_checksum(db));
		assert.deepStrictEqual(await checksums(), [null, APPLIED]);
	});

	test('a checksum set by hand is the text the row is accepted as', async () => {
		// `docs/migrations.md` §Accept an edited migration, on a tracker from before the column
		await db.query(
			`CREATE TABLE schema_version (
				namespace TEXT NOT NULL, name TEXT NOT NULL, sequence INT NOT NULL,
				applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (namespace, name))`
		);
		await seed_applied_row(db, NS, 'm0', 0);
		await seed_applied_row(db, NS, 'm1', 1);
		await db.query('ALTER TABLE schema_version ADD COLUMN IF NOT EXISTS checksum TEXT');
		await db.query('UPDATE schema_version SET checksum = $1 WHERE namespace = $2 AND name = $3', [
			EXPECTED,
			NS,
			'm1'
		]);
		const { log, warnings } = create_warn_log();
		const ns = { namespace: NS, migrations: edited.slice(0, 2), editable: true };
		assert.deepStrictEqual(await run_migrations(db, [ns], { log }), []);
		assert.deepStrictEqual(await run_migrations(db, [{ ...ns, editable: false }]), []);
		assert.deepStrictEqual(warnings, []);
		assert.deepStrictEqual(await checksums(), [null, EXPECTED]);
		// a text other than the accepted one is seen
		await run_migrations(db, [{ ...ns, migrations: ran }], { log });
		assert.lengthOf(warnings, 1);
	});

	test('the declarations: cells are editable, auth and facts append-only', () => {
		assert.deepStrictEqual(
			[AUTH_MIGRATION_NS, CELL_MIGRATION_NS, FACT_MIGRATION_NS].map((ns) => [
				ns.namespace,
				ns.editable
			]),
			[
				['fuz_auth', false],
				['fuz_cell', true],
				['fuz_facts', false]
			]
		);
	});
});

describe('baseline', () => {
	test('happy path: inserts rows for the supplied prefix without executing them', async () => {
		await create_run_log();
		const migrations: Array<Migration> = [logged('bl_0'), logged('bl_1'), logged('bl_2')];
		const ns: MigrationNamespace = { namespace: 'baseline_ns', migrations };

		await baseline(db, ns, ['bl_0', 'bl_1']);

		assert.deepStrictEqual(await read_run_log(), [], 'baseline must not run a migration');

		// no checksum: the caller's list says nothing of the text the schema came from
		const rows = await db.query<{ name: string; sequence: number; checksum: string | null }>(
			'SELECT name, sequence, checksum FROM schema_version WHERE namespace = $1 ORDER BY sequence',
			['baseline_ns']
		);
		assert.deepStrictEqual(
			rows.map((r) => [r.sequence, r.name, r.checksum]),
			[
				[0, 'bl_0', null],
				[1, 'bl_1', null]
			]
		);

		// run_migrations now applies only the un-baselined tail
		const results = await run_migrations(db, [ns]);
		assert.deepStrictEqual(results[0]!.applied_names, ['bl_2']);
		assert.deepStrictEqual(await read_run_log(), ['bl_2']);
	});

	test('happy path on a fresh DB creates the new-shape tracker table', async () => {
		// reset_public_schema already ran in beforeEach — schema_version doesn't exist
		const ns: MigrationNamespace = {
			namespace: 'fresh_baseline_ns',
			migrations: [named('a'), named('b')]
		};
		await baseline(db, ns, ['a', 'b']);

		const cols = await db.query<{ column_name: string }>(
			`SELECT column_name FROM information_schema.columns
			 WHERE table_schema = 'public' AND table_name = 'schema_version'
			 ORDER BY column_name`
		);
		const names = cols.map((c) => c.column_name).sort();
		assert.deepStrictEqual(names, ['applied_at', 'checksum', 'name', 'namespace', 'sequence']);
	});

	test('baseline-name-not-in-code: supplied name absent from the migrations array', async () => {
		const ns: MigrationNamespace = {
			namespace: 'bl_nic_ns',
			migrations: [named('real_0'), named('real_1')]
		};
		const err = assert_migration_error(
			await assert_rejects(() => baseline(db, ns, ['real_0', 'phantom']))
		);
		assert.strictEqual(err.kind, 'baseline-name-not-in-code');
		assert.strictEqual(err.namespace, 'bl_nic_ns');

		// no rows must have been written
		const rows = await db.query<{ name: string }>(
			`SELECT name FROM schema_version WHERE namespace = $1`,
			['bl_nic_ns']
		);
		assert.strictEqual(rows.length, 0);
	});

	test('baseline-name-out-of-order: right names, wrong positions', async () => {
		const ns: MigrationNamespace = {
			namespace: 'bl_oo_ns',
			migrations: [named('first'), named('second'), named('third')]
		};
		const err = assert_migration_error(
			await assert_rejects(() => baseline(db, ns, ['second', 'first']))
		);
		assert.strictEqual(err.kind, 'baseline-name-out-of-order');
		assert.strictEqual(err.namespace, 'bl_oo_ns');
		assert.strictEqual(err.at_index, 0);
	});

	test('baseline-name-out-of-order: a name repeated past the end of the chain', async () => {
		const ns: MigrationNamespace = { namespace: 'bl_end_ns', migrations: [named('first')] };
		const err = assert_migration_error(
			await assert_rejects(() => baseline(db, ns, ['first', 'first']))
		);
		assert.strictEqual(err.kind, 'baseline-name-out-of-order');
		assert.strictEqual(err.at_index, 1);
		// the Rust twin's words
		assert.include(err.message, 'supplied "first" but code expects "<beyond end>"');
	});

	test('empty names: no-op insert, populated guard NOT armed', async () => {
		// Pinning the contract: baseline(ns, []) is a no-op — no rows inserted,
		// no error. The populated guard keys on `existing.length > 0`, so a
		// follow-up call with real names still proceeds (zero rows means the
		// namespace is genuinely uninitialized).
		const ns: MigrationNamespace = {
			namespace: 'empty_baseline_ns',
			migrations: [named('a'), named('b')]
		};

		await baseline(db, ns, []);

		const after_empty = await db.query('SELECT name FROM schema_version WHERE namespace = $1', [
			'empty_baseline_ns'
		]);
		assert.strictEqual(after_empty.length, 0);

		// follow-up baseline with real names still works (guard not armed)
		await baseline(db, ns, ['a']);

		const after_real = await db.query<{ name: string; sequence: number }>(
			'SELECT name, sequence FROM schema_version WHERE namespace = $1 ORDER BY sequence',
			['empty_baseline_ns']
		);
		assert.deepStrictEqual(
			after_real.map((r) => [r.sequence, r.name]),
			[[0, 'a']]
		);
	});

	test('baseline-namespace-already-populated: refuses if any tracker row exists', async () => {
		const ns: MigrationNamespace = {
			namespace: 'bl_pop_ns',
			migrations: [named('a'), named('b')]
		};

		await baseline(db, ns, ['a']);

		const err = assert_migration_error(await assert_rejects(() => baseline(db, ns, ['a', 'b'])));
		assert.strictEqual(err.kind, 'baseline-namespace-already-populated');
		assert.strictEqual(err.namespace, 'bl_pop_ns');
	});

	test('per-namespace populated guard lets multi-call baseline scripts resume', async () => {
		const ns_a: MigrationNamespace = { namespace: 'resume_a', migrations: [named('a0')] };
		const ns_b: MigrationNamespace = { namespace: 'resume_b', migrations: [named('b0')] };

		// "first run partially succeeded" — ns_a baselined, ns_b not yet
		await baseline(db, ns_a, ['a0']);

		// "retry" — ns_a guards itself, but the operator can still baseline ns_b
		await assert_rejects(() => baseline(db, ns_a, ['a0']));
		await baseline(db, ns_b, ['b0']);

		const rows_a = await db.query('SELECT name FROM schema_version WHERE namespace = $1', [
			'resume_a'
		]);
		const rows_b = await db.query('SELECT name FROM schema_version WHERE namespace = $1', [
			'resume_b'
		]);
		assert.strictEqual(rows_a.length, 1);
		assert.strictEqual(rows_b.length, 1);
	});
});

describe('reserved spine namespaces', () => {
	const schema_version_exists = async (): Promise<boolean> => {
		const rows = await db.query(
			`SELECT 1 FROM information_schema.tables
			 WHERE table_schema = 'public' AND table_name = 'schema_version'`
		);
		return rows.length > 0;
	};

	test('run_migrations refuses a consumer namespace under a reserved name before touching the db', async () => {
		for (const namespace of reserved_migration_namespaces) {
			const err = assert_migration_error(
				await assert_rejects(() => run_migrations(db, [{ namespace, migrations: [] }]))
			);
			assert.strictEqual(err.kind, 'namespace-reserved');
			assert.strictEqual(err.namespace, namespace);
			assert.ok(err.message.includes(`"${namespace}"`), err.message);
		}
		assert.strictEqual(await schema_version_exists(), false);
	});

	test('a copy of a spine namespace is refused; the spine object itself is admitted', async () => {
		for (const ns of [AUTH_MIGRATION_NS, CELL_MIGRATION_NS, FACT_MIGRATION_NS]) {
			const err = assert_migration_error(
				await assert_rejects(() => run_migrations(db, [AUTH_MIGRATION_NS, { ...ns }]))
			);
			assert.strictEqual(err.kind, 'namespace-reserved');
		}
		// the refusal covers the whole list, so even the leading auth chain didn't run
		assert.strictEqual(await schema_version_exists(), false);
		assert.doesNotThrow(() =>
			assert_migration_namespaces([AUTH_MIGRATION_NS, CELL_MIGRATION_NS, FACT_MIGRATION_NS])
		);
	});

	test("a consumer can't change a spine namespace's mode or chain", () => {
		for (const ns of [AUTH_MIGRATION_NS, CELL_MIGRATION_NS, FACT_MIGRATION_NS]) {
			const { editable, migrations } = ns;
			const writable = ns as { editable: boolean; migrations: ReadonlyArray<Migration> };
			assert.throws(() => (writable.editable = !editable), TypeError);
			assert.throws(() => (writable.migrations = []), TypeError);
			assert.throws(() => (migrations as Array<Migration>).push(named('extra')), TypeError);
			assert.throws(() => ((migrations[0] as { sql: string }).sql = ''), TypeError);
			assert.strictEqual(ns.editable, editable);
			assert.strictEqual(ns.migrations, migrations);
		}
		// the builder takes no mode, so building one again can't change it either
		assert.strictEqual(create_spine_migration_namespace('fuz_auth', []).editable, false);
		assert.strictEqual(create_spine_migration_namespace('fuz_cell', []).editable, true);
		assert.strictEqual(create_spine_migration_namespace('fuz_facts', []).editable, false);
	});

	test('baseline refuses a consumer namespace under a reserved name', async () => {
		const err = assert_migration_error(
			await assert_rejects(() => baseline(db, { ...CELL_MIGRATION_NS }, []))
		);
		assert.strictEqual(err.kind, 'namespace-reserved');
		assert.strictEqual(await schema_version_exists(), false);
	});

	test('create_spine_migration_namespace refuses an unreserved name', () => {
		assert.throws(
			() => create_spine_migration_namespace('my_app', []),
			/"my_app" is built as a spine namespace but is not a reserved spine name/
		);
	});
});
