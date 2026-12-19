/**
 * Unit tests for the Db wrapper class.
 *
 * Tests query delegation, query_one semantics, and transaction wiring
 * using a mock client — no real database needed.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	Db,
	no_nested_transaction,
	prepared_sql,
	type DbClient,
	type PreparedSql
} from '#lib/db/db.ts';

/** Create a mock DbClient that returns the given rows. */
const create_mock_client = (
	rows: Array<unknown> = []
): DbClient & { calls: Array<{ text: string; values?: Array<unknown> }> } => {
	const calls: Array<{ text: string; values?: Array<unknown> }> = [];
	return {
		calls,
		query: async <T>(text: string, values?: Array<unknown>) => {
			calls.push({ text, values });
			return { rows: rows as Array<T> };
		}
	};
};

describe('Db', () => {
	describe('query', () => {
		test('returns rows from client', async () => {
			const client = create_mock_client([{ id: 1 }, { id: 2 }]);
			const db = new Db({ client, transaction: no_nested_transaction });

			const result = await db.query('SELECT * FROM t');

			assert.deepStrictEqual(result, [{ id: 1 }, { id: 2 }]);
		});

		test('returns empty array for no rows', async () => {
			const client = create_mock_client([]);
			const db = new Db({ client, transaction: no_nested_transaction });

			const result = await db.query('SELECT * FROM t WHERE false');

			assert.deepStrictEqual(result, []);
		});

		test('passes text and values to client', async () => {
			const client = create_mock_client([]);
			const db = new Db({ client, transaction: no_nested_transaction });

			await db.query('SELECT * FROM t WHERE id = $1 AND name = $2', [42, 'test']);

			assert.strictEqual(client.calls.length, 1);
			const call = client.calls[0]!;
			assert.strictEqual(call.text, 'SELECT * FROM t WHERE id = $1 AND name = $2');
			assert.deepStrictEqual(call.values, [42, 'test']);
		});

		test('passes undefined values when omitted', async () => {
			const client = create_mock_client([]);
			const db = new Db({ client, transaction: no_nested_transaction });

			await db.query('SELECT 1');

			assert.strictEqual(client.calls[0]!.values, undefined);
		});

		test('propagates client errors', async () => {
			const client: DbClient = {
				query: async () => {
					throw new Error('connection lost');
				}
			};
			const db = new Db({ client, transaction: no_nested_transaction });

			await assert_rejects(() => db.query('SELECT 1'), /connection lost/);
		});
	});

	describe('query_one', () => {
		test('returns first row when rows exist', async () => {
			const client = create_mock_client([{ id: 1 }, { id: 2 }]);
			const db = new Db({ client, transaction: no_nested_transaction });

			const result = await db.query_one('SELECT * FROM t');

			assert.deepStrictEqual(result, { id: 1 });
		});

		test('returns undefined for no rows', async () => {
			const client = create_mock_client([]);
			const db = new Db({ client, transaction: no_nested_transaction });

			const result = await db.query_one('SELECT * FROM t WHERE false');

			assert.strictEqual(result, undefined);
		});

		test('passes values through', async () => {
			const client = create_mock_client([{ id: 5 }]);
			const db = new Db({ client, transaction: no_nested_transaction });

			await db.query_one('SELECT * FROM t WHERE id = $1', [5]);

			assert.deepStrictEqual(client.calls[0]!.values, [5]);
		});
	});

	describe('transaction', () => {
		test('delegates to injected transaction function', async () => {
			const client = create_mock_client([]);
			let transaction_called = false;

			const db = new Db({
				client,
				transaction: async (fn) => {
					transaction_called = true;
					const tx_db = new Db({ client, transaction: no_nested_transaction });
					return fn(tx_db);
				}
			});

			await db.transaction(async (tx) => {
				await tx.query('INSERT INTO t VALUES ($1)', [1]);
			});

			assert.ok(transaction_called);
		});

		test('returns value from callback', async () => {
			const client = create_mock_client([]);
			const db = new Db({
				client,
				transaction: async (fn) => {
					const tx_db = new Db({ client, transaction: no_nested_transaction });
					return fn(tx_db);
				}
			});

			const result = await db.transaction(async () => 'hello');

			assert.strictEqual(result, 'hello');
		});

		test('propagates callback errors', async () => {
			const client = create_mock_client([]);
			const db = new Db({
				client,
				transaction: async (fn) => {
					const tx_db = new Db({ client, transaction: no_nested_transaction });
					return fn(tx_db);
				}
			});

			await assert_rejects(
				() =>
					db.transaction(async () => {
						throw new Error('rollback me');
					}),
				/rollback me/
			);
		});
	});
});

describe('prepared_sql', () => {
	test('without a query_prepared hook, the client runs the text', async () => {
		const client = create_mock_client([{ n: 1 }]);
		const db = new Db({ client, transaction: no_nested_transaction });
		const sql = prepared_sql('SELECT $1::int AS n');

		assert.deepStrictEqual(await db.query_one(sql, [1]), { n: 1 });
		assert.deepStrictEqual(client.calls, [{ text: 'SELECT $1::int AS n', values: [1] }]);
	});

	test('with a query_prepared hook, the hook gets the statement and the client nothing', async () => {
		const client = create_mock_client();
		const prepared: Array<{ sql: PreparedSql; values?: Array<unknown> }> = [];
		const db = new Db({
			client,
			transaction: no_nested_transaction,
			query_prepared: async <T>(sql: PreparedSql, values?: Array<unknown>) => {
				prepared.push({ sql, values });
				return { rows: [{ n: 2 }] as Array<T> };
			}
		});
		const sql = prepared_sql('SELECT 2 AS n');

		assert.deepStrictEqual(await db.query(sql), [{ n: 2 }]);
		assert.deepStrictEqual(await db.query('SELECT 3'), []);
		assert.strictEqual(prepared.length, 1);
		assert.strictEqual(prepared[0]!.sql, sql);
		assert.deepStrictEqual(
			client.calls.map((c) => c.text),
			['SELECT 3'],
			'a plain string still goes to the client'
		);
	});

	test('the name is a hash of the text', () => {
		const a = prepared_sql('SELECT 1');
		assert.match(a.name, /^fuz_[0-9a-f]{32}$/);
		assert.strictEqual(a.name, prepared_sql('SELECT 1').name, 'one text, one name');
		assert.notStrictEqual(a.name, prepared_sql('SELECT 2').name);
	});
});

describe('no_nested_transaction', () => {
	test('throws immediately', () => {
		assert.throws(
			() => no_nested_transaction(async () => {}),
			/Nested transactions are not supported/
		);
	});
});
