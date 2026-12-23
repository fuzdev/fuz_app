/**
 * `create_pg_pool`'s checkout bound against the installed pg-pool, on real
 * Postgres — skipped unless `FUZ_TEST_POSTGRES_URL` is set.
 *
 * Every case holds the pool's one client so a checkout must wait, then reads
 * what the wait answers: a `DbCheckoutError` once the bound passes (on a
 * per-statement `query` and a transaction's `connect` alike), a statement under
 * a longer per-call bound (`Db.with_checkout_timeout`) running once the client
 * comes back, and a failed query on a checked-out client staying the driver's
 * error.
 *
 * A transaction whose statement failed with the error swallowed has nothing to
 * commit: Postgres answers its `COMMIT` with `ROLLBACK`, and the transaction
 * must throw rather than report success, with a plain error: nothing
 * committed, for certain. A `COMMIT` the server refuses throws a
 * `TransactionCommitError`; a statement failing inside the callback throws its
 * own error. A transaction whose connection dies
 * mid-statement throws that statement's error, not the failed `ROLLBACK`'s,
 * and a connection lost there or while idle in the pool ends no process.
 *
 * @module
 */

// @module-tag postgres-only

import { describe, assert, test, afterEach } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import {
	create_pg_db,
	create_pg_pool,
	DEFAULT_DB_SESSION_TIMEOUTS,
	register_pg_type_parsers,
	type DbCheckoutPool,
	type DbSessionTimeouts
} from '#lib/db/db_pg.ts';
import { is_db_checkout_error } from '#lib/db/db_checkout_error.ts';
import {
	Db,
	is_transaction_commit_error,
	no_nested_transaction,
	prepared_sql
} from '#lib/db/db.ts';
import { run_migrations } from '#lib/db/migrate.ts';
import { is_pg_timeout, pg_error_code } from '#lib/db/pg_error.ts';
import { with_database_name } from '#lib/db/postgres_url.ts';
import {
	create_test_postgres_database,
	drop_test_postgres_database,
	FUZ_TEST_POSTGRES_URL_ENV,
	TEST_DATABASE_PREFIX,
	to_test_postgres_url
} from '#lib/testing/db.ts';

// the server's admin database itself: every case here only reads and ends connections,
// but for the migration's, in a database of its own
const url = to_test_postgres_url(process.env[FUZ_TEST_POSTGRES_URL_ENV]);

/** A pool of one client whose checkouts give up after `checkout_timeout_ms`. */
const create_one_client_pool = async (
	checkout_timeout_ms: number,
	log?: Pick<Logger, 'warn'>,
	session_timeouts?: Partial<DbSessionTimeouts>,
	connection_string = url!
): Promise<DbCheckoutPool> => {
	const { default: pg } = await import('pg');
	await register_pg_type_parsers();
	const pool = create_pg_pool(pg, {
		connection_string,
		checkout_timeout_ms,
		log,
		session_timeouts: { ...DEFAULT_DB_SESSION_TIMEOUTS, ...session_timeouts }
	});
	// one client, so a held checkout leaves the next one waiting (test-only:
	// production keeps pg-pool's default size)
	pool.options.max = 1;
	return pool;
};

const pools: Array<DbCheckoutPool> = [];
afterEach(async () => {
	for (const pool of pools.splice(0)) await pool.end();
});

describe.skipIf(!url)('create_pg_pool — the checkout bound', () => {
	test('a statement waiting past the bound throws DbCheckoutError', async () => {
		const pool = await create_one_client_pool(50);
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const held = await pool.connect();
		try {
			const started = Date.now();
			const err = await assert_rejects(() => db.query('SELECT 1'));
			assert.ok(is_db_checkout_error(err), String(err));
			assert.isBelow(Date.now() - started, 2_000, 'it gave up at the bound');
			// a transaction checks out through the same `connect`
			const tx_err = await assert_rejects(() => db.transaction(async () => undefined));
			assert.ok(is_db_checkout_error(tx_err), String(tx_err));
		} finally {
			held.release();
		}
		// the pool still serves once the client is back
		assert.deepStrictEqual(await db.query<{ n: number }>('SELECT 1 AS n'), [{ n: 1 }]);
	});

	test('with_checkout_timeout lends one statement a longer wait on the same pool', async () => {
		const pool = await create_one_client_pool(50);
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const held = await pool.connect();
		const waiting = db.with_checkout_timeout(5_000).query<{ n: number }>('SELECT 2 AS n');
		await new Promise((resolve) => setTimeout(resolve, 300));
		held.release();
		assert.deepStrictEqual(await waiting, [{ n: 2 }], 'it outlasted the pool bound');
		// the pool's own bound is back for everyone else
		const again = await pool.connect();
		try {
			const err = await assert_rejects(() => db.query('SELECT 1'));
			assert.ok(is_db_checkout_error(err), 'the lent bound did not stick');
		} finally {
			again.release();
		}
	});

	test('a failed query on a checked-out client is the driver error, not a checkout failure', async () => {
		const pool = await create_one_client_pool(5_000);
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const err = await assert_rejects(() => db.query('SELECT * FROM no_such_table_here'));
		assert.ok(!is_db_checkout_error(err), String(err));
	});
});

describe.skipIf(!url)('create_pg_db — transactions', () => {
	test('a swallowed statement failure throws at COMMIT', async () => {
		const pool = await create_one_client_pool(5_000);
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const err = await assert_rejects(() =>
			db.transaction(async (tx_db) => {
				// the failure aborts the transaction; the swallowed error hides it
				await tx_db.query('SELECT 1 / 0').catch(() => undefined);
				return 'done';
			})
		);
		assert.isFalse(
			is_transaction_commit_error(err),
			'a swallowed statement error: certainly not committed'
		);
		assert.include(err.message, 'transaction aborted before COMMIT');
		// the client went back to the pool clean
		assert.deepStrictEqual(await db.query<{ n: number }>('SELECT 1 AS n'), [{ n: 1 }]);
	});

	test('a COMMIT the server refuses throws a TransactionCommitError keeping its code', async () => {
		const pool = await create_one_client_pool(5_000);
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const err = await assert_rejects(() =>
			db.transaction(async (tx_db) => {
				// a deferred constraint is checked at COMMIT, so the statements pass
				// and the commit itself is refused
				await tx_db.query(
					'CREATE TEMP TABLE commit_refusal (id int UNIQUE DEFERRABLE INITIALLY DEFERRED) ON COMMIT DROP'
				);
				await tx_db.query('INSERT INTO commit_refusal VALUES (1), (1)');
				return 'done';
			})
		);
		assert.ok(is_transaction_commit_error(err), 'the commit step failed');
		// read through to the driver's error
		assert.strictEqual(pg_error_code(err), '23505', String(err));
		assert.deepStrictEqual(await db.query<{ n: number }>('SELECT 1 AS n'), [{ n: 1 }]);
	});

	test('a statement refused inside the callback is not the commit step', async () => {
		const pool = await create_one_client_pool(5_000);
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const err = await assert_rejects(() =>
			db.transaction(async (tx_db) => {
				await tx_db.query('SELECT 1 / 0');
				return 'done';
			})
		);
		assert.isFalse(is_transaction_commit_error(err), 'a throw from the callback is never wrapped');
		assert.strictEqual(pg_error_code(err), '22012', String(err));
	});

	test('a connection killed mid-transaction surfaces its own error, not the failed ROLLBACK', async () => {
		const pool = await create_one_client_pool(5_000);
		pools.push(pool);
		// no listener of the test's own: an unheard `error` would fail the run
		const removed = new Promise((resolve) => pool.once('remove', resolve));
		const { db } = create_pg_db(pool);
		const { default: pg } = await import('pg');
		const killer = new pg.Client({ connectionString: url });
		await killer.connect();
		try {
			const err = await assert_rejects(() =>
				db.transaction(async (tx_db) => {
					const [row] = await tx_db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
					const sleeping = tx_db.query('SELECT pg_sleep(30)');
					// handled now: the kill may reject it before the killer's own answer arrives
					sleeping.catch(() => {});
					await killer.query('SELECT pg_terminate_backend($1)', [row!.pid]);
					await sleeping;
				})
			);
			// 57P01 admin_shutdown — the statement's own error, not pg's "not queryable"
			assert.strictEqual(pg_error_code(err), '57P01', String(err));
			assert.isFalse(is_transaction_commit_error(err), 'the callback threw, before any commit');
			await removed;
		} finally {
			await killer.end();
		}
		// the dead client was discarded: the pool's next checkout is a live one
		assert.deepStrictEqual(await db.query<{ n: number }>('SELECT 1 AS n'), [{ n: 1 }]);
	});

	test('an idle client losing its connection is reported, and the next query connects afresh', async () => {
		const warnings: Array<string> = [];
		const pool = await create_one_client_pool(5_000, {
			warn: (...args: Array<unknown>) => warnings.push(args.join(' '))
		});
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const [row] = await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
		const removed = new Promise((resolve) => pool.once('remove', resolve));
		const { default: pg } = await import('pg');
		const killer = new pg.Client({ connectionString: url });
		await killer.connect();
		try {
			// the client sits idle in the pool; no listener of the test's own
			await killer.query('SELECT pg_terminate_backend($1)', [row!.pid]);
			await removed;
		} finally {
			await killer.end();
		}
		assert.strictEqual(warnings.length, 1, 'the lost connection was reported once');
		assert.include(warnings[0], 'lost its connection while idle');
		const [next] = await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
		assert.notStrictEqual(next!.pid, row!.pid, 'a fresh connection');
	});
});

describe.skipIf(!url)('create_pg_db — prepared statements', () => {
	/** The statements prepared on the connection that runs this. */
	const PREPARED_NAMES = 'SELECT name FROM pg_prepared_statements ORDER BY name';

	test('a PreparedSql runs as a named statement, prepared once on the connection', async () => {
		// one client, so every statement here runs on the same connection
		const pool = await create_one_client_pool(5_000);
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const sql = prepared_sql('SELECT $1::int + 1 AS n');

		assert.deepStrictEqual(await db.query(PREPARED_NAMES), []);
		assert.deepStrictEqual(await db.query_one(sql, [1]), { n: 2 });
		assert.deepStrictEqual(await db.query_one(sql, [2]), { n: 3 }, 'run again by name');
		assert.deepStrictEqual(await db.query(PREPARED_NAMES), [{ name: sql.name }]);

		// a transaction and a longer checkout bound run it by name on the same connection
		await db.transaction(async (tx_db) => {
			assert.deepStrictEqual(await tx_db.query_one(sql, [3]), { n: 4 });
		});
		const audit_db = db.with_checkout_timeout(10_000);
		assert.deepStrictEqual(await audit_db.query_one(sql, [4]), { n: 5 });
		const other = prepared_sql('SELECT 7 AS n');
		assert.deepStrictEqual(await audit_db.query_one(other), { n: 7 });
		assert.deepStrictEqual(
			await db.query(PREPARED_NAMES),
			[{ name: sql.name }, { name: other.name }].sort((a, b) => (a.name < b.name ? -1 : 1))
		);
	});

	test('a statement first prepared in a transaction stays prepared after it', async () => {
		const pool = await create_one_client_pool(5_000);
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const sql = prepared_sql('SELECT 8 AS n');

		await db.transaction(async (tx_db) => {
			assert.deepStrictEqual(await tx_db.query_one(sql), { n: 8 });
		});
		assert.deepStrictEqual(await db.query(PREPARED_NAMES), [{ name: sql.name }]);
		assert.deepStrictEqual(await db.query_one(sql), { n: 8 });
	});
});

describe.skipIf(!url)('create_pg_pool — the session timeouts', () => {
	const show = async (pool: DbCheckoutPool, name: string): Promise<unknown> =>
		(await pool.query(`SHOW ${name}`)).rows[0][name];

	test('a session holds the defaults through a reset', async () => {
		const pool = await create_one_client_pool(5_000);
		pools.push(pool);
		await pool.query('SET statement_timeout = 0; SET lock_timeout = 0; RESET ALL');
		assert.strictEqual(await show(pool, 'statement_timeout'), '30s');
		assert.strictEqual(await show(pool, 'lock_timeout'), '10s');
		assert.strictEqual(await show(pool, 'idle_in_transaction_session_timeout'), '30s');
	});

	test('a statement past its timeout fails, and the client stays usable', async () => {
		const pool = await create_one_client_pool(5_000, undefined, { statement_ms: 250 });
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const err = await assert_rejects(() => db.query('SELECT pg_sleep(30)'));
		assert.strictEqual(pg_error_code(err), '57014');
		assert.isTrue(is_pg_timeout(err));
		assert.deepStrictEqual(await db.query('SELECT 1 AS n'), [{ n: 1 }]);
	});

	test('a lock wait past its timeout fails', async () => {
		const holder = await create_one_client_pool(5_000);
		const pool = await create_one_client_pool(5_000, undefined, { lock_ms: 250 });
		pools.push(holder, pool);
		const key = 7_290_116_401;
		const held = await holder.connect();
		try {
			await held.query('SELECT pg_advisory_lock($1)', [key]);
			const err = await assert_rejects(() =>
				create_pg_db(pool).db.query('SELECT pg_advisory_lock($1)', [key])
			);
			assert.strictEqual(pg_error_code(err), '55P03');
		} finally {
			await held.query('SELECT pg_advisory_unlock($1)', [key]);
			held.release();
		}
	});

	test('an idle transaction is ended, and its client never reused', async () => {
		const warnings: Array<string> = [];
		const log = { warn: (...args: Array<unknown>) => void warnings.push(args.join(' ')) };
		const pool = await create_one_client_pool(5_000, log, { idle_in_transaction_ms: 250 });
		pools.push(pool);
		const { db } = create_pg_db(pool);
		const pid = async (): Promise<number> =>
			(await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0]!.pid;
		const ended = await pid();
		const err = await assert_rejects(() =>
			db.transaction(async (tx) => {
				await new Promise((resolve) => setTimeout(resolve, 1000));
				await tx.query('SELECT 1');
			})
		);
		// the statement after it reports a lost connection, not the server's reason
		assert.isFalse(is_pg_timeout(err), String(err));
		assert.notStrictEqual(await pid(), ended);
		assert.isAbove(warnings.length, 0, 'the lost connection is reported');
	});

	test('a migration outlasts the limits, which the pool keeps', async () => {
		// a database of its own, since this one writes
		const name = `${TEST_DATABASE_PREFIX}db_pg_${process.pid}`;
		await create_test_postgres_database(url!, name);
		const limits = { statement_ms: 250, lock_ms: 250, idle_in_transaction_ms: 250 };
		const pool = await create_one_client_pool(
			5_000,
			undefined,
			limits,
			with_database_name(url!, name)
		);
		try {
			const { db } = create_pg_db(pool);
			// the runner sends a migration's statements back to back, so idle ahead of one here
			const idling_db = new Db({
				client: db.client,
				transaction: async (fn) =>
					db.transaction(async (tx) =>
						fn(
							new Db({
								client: {
									query: async (text, values) => {
										if (text.includes('slow_migration')) {
											await new Promise((resolve) => setTimeout(resolve, 600));
										}
										return tx.client.query(text, values);
									}
								},
								transaction: no_nested_transaction
							})
						)
					)
			});
			const results = await run_migrations(idling_db, [
				{
					namespace: 'exempt_ns',
					migrations: [
						{ name: 'slow', sql: 'SELECT pg_sleep(1); CREATE TABLE slow_migration (id INT)' }
					]
				}
			]);
			assert.strictEqual(results.length, 1);
			assert.strictEqual(await show(pool, 'statement_timeout'), '250ms');
		} finally {
			await pool.end();
			await drop_test_postgres_database(url!, name);
		}
		// a database created and dropped around a migration that sleeps by design
	}, 30_000);
});
