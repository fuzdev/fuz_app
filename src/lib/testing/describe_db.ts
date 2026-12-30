import './assert_dev_env.ts';

/**
 * The vitest-bound database test helpers: `create_describe_db`, which runs a
 * suite once per `DbFactory` (`testing/db.ts`), and `assert_columns_match_live`,
 * the named-projection drift guard. Apart from `testing/db.ts` so the
 * factories stay vitest-free for the spawned spine binary.
 *
 * @module
 */

import {
	describe,
	beforeAll,
	beforeEach,
	afterAll,
	assert,
	onTestFinished,
	TestRunner
} from 'vitest';

import type { Db } from '../db/db.ts';
import { assert_valid_sql_identifier } from '../db/sql_identifier.ts';
import { query_public_columns } from '../db/schema_ready.ts';
import { reset_auth_singletons, type DbFactory } from './db.ts';
import {
	announce_db_invariant_exclusions,
	assert_db_invariants,
	take_app_checks_db_invariants
} from './db_invariants.ts';
import { DB_INVARIANTS_EXCLUDE_ALL, type DbInvariantExclusions } from './db_invariant_queries.ts';

/**
 * The invariants `describe_db` leaves unchecked unless a suite opts back in
 * (`DescribeDbOptions.include_db_invariants`), each with its reason.
 * `create_test_app` checks them.
 */
export const DESCRIBE_DB_DEFAULT_INVARIANT_EXCLUSIONS = {
	account_without_bootstrap: "query-level suites write accounts without the spine's bootstrap"
} as const satisfies DbInvariantExclusions;

export interface DescribeDbOptions {
	/**
	 * Database invariants left unchecked after each of this suite's tests, each
	 * with the reason the suite's state is deliberate — rows a query-level test
	 * writes by hand without the cascade the spine would run. Added to
	 * `DESCRIBE_DB_DEFAULT_INVARIANT_EXCLUSIONS`; `{all: reason}` alone turns
	 * the check off. `describe_db` checks nothing without `account` among the
	 * truncate tables.
	 */
	exclude_db_invariants?: DbInvariantExclusions;
	/**
	 * Invariants of `DESCRIBE_DB_DEFAULT_INVARIANT_EXCLUSIONS` this suite checks
	 * after all — a suite whose tests bootstrap every account they write. One
	 * that `exclude_db_invariants` names too stays unchecked. `describe_db`
	 * checks nothing without `account` among the truncate tables.
	 */
	include_db_invariants?: ReadonlyArray<keyof typeof DESCRIBE_DB_DEFAULT_INVARIANT_EXCLUSIONS>;
}

/**
 * Resolve a suite's exclusions: the defaults less `include`, plus the suite's own.
 *
 * @throws Error on an `include_db_invariants` entry that isn't a default
 *   exclusion, or any `include_db_invariants` beside `{all}`
 */
const resolve_describe_db_exclusions = (
	options: DescribeDbOptions | undefined,
	label: string
): DbInvariantExclusions => {
	const exclude = options?.exclude_db_invariants;
	if (exclude?.[DB_INVARIANTS_EXCLUDE_ALL] !== undefined) {
		if (options?.include_db_invariants?.length) {
			throw new Error(
				`${label}: include_db_invariants checks nothing beside exclude_db_invariants '${DB_INVARIANTS_EXCLUDE_ALL}'`
			);
		}
		return exclude;
	}
	const defaults: Record<string, string> = { ...DESCRIBE_DB_DEFAULT_INVARIANT_EXCLUSIONS };
	for (const name of options?.include_db_invariants ?? []) {
		if (!Object.hasOwn(DESCRIBE_DB_DEFAULT_INVARIANT_EXCLUSIONS, name)) {
			throw new Error(`${label}: include_db_invariants '${name}' is not excluded by default`);
		}
		delete defaults[name];
	}
	return { ...defaults, ...exclude };
};

/**
 * A `describe_db` bound to its factories and truncate tables.
 *
 * `get_db` returns `undefined` until the suite's `beforeAll` has run, so call it
 * in a test or a hook, not at collection.
 */
export type DescribeDb = (
	name: string,
	fn: (get_db: () => Db) => void,
	options?: DescribeDbOptions
) => void;

/** How long creating or closing a suite's database may take: PostgreSQL waits on the disk for each. */
const DB_HOOK_TIMEOUT_MS = 60_000;

/**
 * Create a `describe_db` function, which runs a suite once per factory.
 *
 * Each factory gets its own `describe` block, skipped when the factory is. Its
 * tests share one database, created in `beforeAll` and closed in `afterAll`,
 * with the `truncate_tables` emptied before each test. A factory's `tags` are
 * the block's vitest tags, inherited by every test in it.
 *
 * When `truncate_tables` includes the auth namespace's `account`,
 * `reset_auth_singletons` also restores `app_settings` and `bootstrap_lock`
 * before each test, and the database invariants are checked when each test
 * finishes (`assert_db_invariants`), less the suite's exclusions
 * (`DescribeDbOptions`).
 *
 * A test that failed isn't checked. One that built a `create_test_app` app on
 * the suite's database is checked by that app instead, with the app's own
 * exclusions.
 *
 * @param truncate_tables - tables to empty before each test, in one `TRUNCATE … CASCADE`,
 *   which empties every table that references them too
 * @throws Error when a `truncate_tables` entry isn't a plain SQL identifier
 *   (`assert_valid_sql_identifier`). The returned function throws, at collection, on
 *   exclusions `validate_db_invariant_exclusions` refuses, and on an
 *   `include_db_invariants` name that isn't excluded by default or sits beside `all`.
 */
export const create_describe_db = (
	factories: DbFactory | Array<DbFactory>,
	truncate_tables: Array<string>
): DescribeDb => {
	const factory_list = Array.isArray(factories) ? factories : [factories];
	const truncate_sql =
		truncate_tables.length > 0
			? `TRUNCATE ${truncate_tables.map(assert_valid_sql_identifier).join(', ')} CASCADE`
			: null;
	// a suite that clears the auth rows resets the rest of the auth state, and
	// is held to the invariants that state promises
	const resets_auth = truncate_tables.includes('account');
	return (name, fn, options) => {
		const label = `describe_db ${name}`;
		announce_db_invariant_exclusions(options?.exclude_db_invariants, label);
		const exclude = resolve_describe_db_exclusions(options, label);
		for (const factory of factory_list) {
			const describe_fn = factory.skip ? describe.skip : describe;
			describe_fn(`${name} (${factory.name})`, { tags: factory.tags }, () => {
				let db: Db | undefined;
				beforeAll(async () => {
					db = await factory.create();
				}, DB_HOOK_TIMEOUT_MS);
				beforeEach(async () => {
					if (!db) return;
					if (truncate_sql) await db.query(truncate_sql);
					if (!resets_auth) return;
					await reset_auth_singletons(db);
					const test_db = db;
					const task = TestRunner.getCurrentTest();
					if (!task) return;
					onTestFinished(async ({ task: finished }) => {
						// a test app over this database checks it with the test's exclusions
						if (take_app_checks_db_invariants(task, test_db)) return;
						if (finished.result?.state === 'fail') return;
						await assert_db_invariants({ db: test_db }, `describe_db ${factory.name}`, exclude);
					});
				});
				afterAll(async () => {
					if (db) await factory.close(db);
				}, DB_HOOK_TIMEOUT_MS);
				fn(() => db!);
			});
		}
	};
};

/**
 * Assert that a `*_COLUMNS` projection const names exactly the live columns of `table`, in
 * any order. A column dropped from the table fails each query that names it, but one added
 * to the table and not to the const would silently be missing from every row read.
 *
 * It guards one const. To catch a table that has none, keep a table → const registry and
 * assert its keys against `query_public_columns`.
 *
 * @param db - a database with the schema migrated
 * @param table - the `public`-schema table the const projects
 * @param columns - the projection const's column names
 */
export const assert_columns_match_live = async (
	db: Db,
	table: string,
	columns: ReadonlyArray<string>
): Promise<void> => {
	const live = await query_public_columns(db, { table });
	assert.ok(Object.hasOwn(live, table), `table "${table}" is not in the live public schema`);
	assert.deepEqual([...columns].sort(), live[table]);
};
