/**
 * Unit tests for `db/db_pg.ts` that connect to nothing: `create_pg_db` over a
 * stub pool, and the config `create_pg_pool` builds (`db_pg.db.test.ts` runs
 * the adapter on Postgres).
 *
 * @module
 */

import { EventEmitter } from 'node:events';
import pg from 'pg';
import { describe, assert, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import {
	create_pg_db,
	create_pg_pool,
	DEFAULT_DB_SESSION_TIMEOUTS,
	type DbCheckoutPool
} from '#lib/db/db_pg.ts';
import { is_transaction_commit_error, TransactionCommitError } from '#lib/db/db.ts';

/** Options for `create_stub_pool`. */
interface StubPoolOptions {
	/** The command tag the client answers `COMMIT` with. */
	commit_command?: string;
	/** Statements the client rejects, each with its own error. */
	reject?: Partial<Record<string, Error>>;
}

/**
 * A pool whose one client answers `COMMIT` with `commit_command`, rejects each
 * statement in `reject`, and records every statement, its release argument,
 * and every warning on the pool's `connection_log`.
 */
const create_stub_pool = (
	options: StubPoolOptions = {}
): {
	pool: DbCheckoutPool;
	client: EventEmitter;
	statements: Array<string>;
	warnings: Array<string>;
} => {
	const { commit_command = 'COMMIT', reject = {} } = options;
	const statements: Array<string> = [];
	const client = Object.assign(new EventEmitter(), {
		query: async (text: string) => {
			statements.push(text);
			const err = reject[text];
			if (err) throw err;
			return { command: text === 'COMMIT' ? commit_command : text, rows: [] };
		},
		release: (broken?: boolean) => {
			statements.push(broken ? 'release broken' : 'release');
		}
	});
	const warnings: Array<string> = [];
	const connection_log = { warn: (...args: Array<unknown>) => warnings.push(args.join(' ')) };
	const pool = { connect: async () => client, connection_log } as unknown as DbCheckoutPool;
	return { pool, client, statements, warnings };
};

/** The error pg's client throws once its connection is gone. */
const create_connection_error = (): Error =>
	new Error('Client has encountered a connection error and is not queryable');

describe('create_pg_db transaction', () => {
	test('a COMMIT answered with COMMIT returns the result', async () => {
		const { pool, statements } = create_stub_pool();
		const { db } = create_pg_db(pool);
		assert.strictEqual(await db.transaction(async () => 'done'), 'done');
		assert.deepStrictEqual(statements, ['BEGIN', 'COMMIT', 'release']);
	});

	test('a COMMIT answered with ROLLBACK throws instead of reporting success, and not as a commit error', async () => {
		const { pool, statements } = create_stub_pool({ commit_command: 'ROLLBACK' });
		const { db } = create_pg_db(pool);
		const err = await assert_rejects(() => db.transaction(async () => 'done'));
		assert.isFalse(
			is_transaction_commit_error(err),
			'a swallowed statement error: certainly not committed'
		);
		assert.include(err.message, 'transaction aborted before COMMIT');
		assert.strictEqual(statements.at(-1), 'release', 'the client went back to the pool');
	});

	test('a failed ROLLBACK keeps the original error, is warned, and releases the client as broken', async () => {
		const { pool, statements, warnings } = create_stub_pool({
			reject: { ROLLBACK: create_connection_error() }
		});
		const { db } = create_pg_db(pool);
		const original = new Error('the transaction body failed');
		const err = await assert_rejects(() =>
			db.transaction(async () => {
				throw original;
			})
		);
		assert.strictEqual(err, original);
		assert.isFalse(is_transaction_commit_error(err), 'a throw from the callback is never wrapped');
		assert.deepStrictEqual(statements, ['BEGIN', 'ROLLBACK', 'release broken']);
		assert.deepStrictEqual(warnings, [
			'database transaction rollback failed: Client has encountered a connection error and is not queryable'
		]);
	});

	test('a COMMIT lost with the connection throws a TransactionCommitError over the COMMIT error, not the ROLLBACK one', async () => {
		const commit_error = create_connection_error();
		const { pool, statements } = create_stub_pool({
			reject: { COMMIT: commit_error, ROLLBACK: create_connection_error() }
		});
		const { db } = create_pg_db(pool);
		const err = await assert_rejects(() => db.transaction(async () => 'done'));
		assert.ok(is_transaction_commit_error(err), 'the commit step failed');
		assert.strictEqual(err.cause, commit_error);
		assert.deepStrictEqual(statements, ['BEGIN', 'COMMIT', 'ROLLBACK', 'release broken']);
	});

	test('a commit error from a transaction inside the callback is rewrapped plain', async () => {
		const { pool, statements } = create_stub_pool();
		const { db } = create_pg_db(pool);
		const inner = new TransactionCommitError({ cause: new Error('inner COMMIT lost') });
		const err = await assert_rejects(() =>
			db.transaction(async () => {
				throw inner;
			})
		);
		assert.isFalse(is_transaction_commit_error(err), 'it must not pass for the outer commit');
		assert.strictEqual(err.cause, inner);
		assert.deepStrictEqual(statements, ['BEGIN', 'ROLLBACK', 'release']);
	});

	test('a ROLLBACK that succeeds releases the client for reuse', async () => {
		const { pool, statements, warnings } = create_stub_pool();
		const { db } = create_pg_db(pool);
		const original = new Error('the transaction body failed');
		const err = await assert_rejects(() =>
			db.transaction(async () => {
				throw original;
			})
		);
		assert.strictEqual(err, original);
		assert.deepStrictEqual(statements, ['BEGIN', 'ROLLBACK', 'release']);
		assert.deepStrictEqual(warnings, [], 'nothing to warn of');
	});

	test('an error event on the held client is heard, warned, and the client released broken', async () => {
		const { pool, client, statements, warnings } = create_stub_pool();
		const { db } = create_pg_db(pool);
		const result = await db.transaction(async () => {
			// unheard, `emit` would throw it here
			client.emit('error', create_connection_error());
			return 'done';
		});
		assert.strictEqual(result, 'done');
		assert.deepStrictEqual(statements, ['BEGIN', 'COMMIT', 'release broken']);
		assert.strictEqual(client.listenerCount('error'), 0, 'the listener left with the checkout');
		assert.deepStrictEqual(warnings, [
			'database connection error: Client has encountered a connection error and is not queryable'
		]);
	});

	test('the original error still rethrows when the client errors and the ROLLBACK fails', async () => {
		const { pool, client, statements, warnings } = create_stub_pool({
			reject: { ROLLBACK: create_connection_error() }
		});
		const { db } = create_pg_db(pool);
		const original = new Error('the transaction body failed');
		const err = await assert_rejects(() =>
			db.transaction(async () => {
				client.emit('error', create_connection_error());
				throw original;
			})
		);
		assert.strictEqual(err, original);
		assert.deepStrictEqual(statements, ['BEGIN', 'ROLLBACK', 'release broken']);
		assert.strictEqual(warnings.length, 2, 'the heard error and the failed rollback');
	});
});

describe('create_pg_db with_checkout_timeout', () => {
	test('each call sets the bound, one on a `Db` that already has its own included', async () => {
		const bounds: Array<number> = [];
		const pool = {
			query_with_checkout_timeout: async (timeout_ms: number) => {
				bounds.push(timeout_ms);
				return { rows: [] };
			}
		} as unknown as DbCheckoutPool;
		const short = create_pg_db(pool).db.with_checkout_timeout(100);
		await short.with_checkout_timeout(5000).query('SELECT 1');
		await short.query('SELECT 1');
		assert.deepStrictEqual(bounds, [5000, 100]);
	});
});

describe('create_pg_pool — the checkout bound', () => {
	test('a bound past the longest timer delay is capped at it, and 0 stays 0', async () => {
		// the bound pg-pool would hand `setTimeout`, which fires at once past the longest delay
		const armed: Array<number | undefined> = [];
		class RecordingPool extends pg.Pool {
			override connect(callback?: unknown): any {
				armed.push(this.options.connectionTimeoutMillis);
				const err = new Error('recorded');
				if (typeof callback !== 'function') return Promise.reject(err);
				callback(err, undefined, () => {});
			}
		}
		const create = (checkout_timeout_ms: number) =>
			create_pg_db(
				create_pg_pool(
					{ Pool: RecordingPool },
					{ connection_string: 'postgres://u@localhost/db', checkout_timeout_ms }
				)
			).db;
		for (const ms of [2 ** 31, Infinity, 2 ** 31 - 1, 0]) {
			await assert_rejects(() => create(ms).query('SELECT 1'));
			await assert_rejects(() => create(1000).with_checkout_timeout(ms).query('SELECT 1'));
		}
		const longest = 2 ** 31 - 1;
		assert.deepStrictEqual(armed, [longest, longest, longest, longest, longest, longest, 0, 0]);
	});
});

describe('create_pg_pool — the session timeouts', () => {
	const create = (
		connection_string: string,
		session_timeouts?: typeof DEFAULT_DB_SESSION_TIMEOUTS
	) => create_pg_pool(pg, { connection_string, checkout_timeout_ms: 1000, session_timeouts });

	/** The three settings as pg itself resolves them for a connection. */
	const resolved = (pool: DbCheckoutPool): Array<unknown> => {
		const { connectionParameters: params } = new pg.Client(pool.options) as unknown as {
			connectionParameters: Record<string, unknown>;
		};
		return [
			params.statement_timeout,
			params.lock_timeout,
			params.idle_in_transaction_session_timeout
		];
	};

	test('the defaults, and the options in their place', () => {
		assert.deepStrictEqual(resolved(create('postgres://u@localhost/db')), [30_000, 10_000, 30_000]);
		// 0 would turn each off
		assert.deepStrictEqual(
			resolved(
				create('postgres://u@localhost/db', {
					statement_ms: 0,
					lock_ms: 0.2,
					idle_in_transaction_ms: 1500.5
				})
			),
			[1, 1, 1501]
		);
	});

	test('a URL that sets one is refused, naming it and no password', () => {
		for (const name of [
			'statement_timeout',
			'lock_timeout',
			'idle_in_transaction_session_timeout',
			'options',
			// percent-encoded, as pg's parser reads it
			'%73tatement_timeout',
			// the WHATWG parser drops these
			'statement_time\tout',
			'lock_timeout\n'
		]) {
			let caught: unknown;
			try {
				create(`postgres://u:hunter2@localhost/db?application_name=x&${name}=0`);
			} catch (err) {
				caught = err;
			}
			assert.instanceOf(caught, Error, name);
			assert.include(caught.message, decodeURIComponent(name).replace(/[\t\n]/g, ''));
			assert.notInclude(caught.message, 'hunter2');
		}
		create('postgres://u@localhost/db?application_name=statement_timeout');
	});
});
