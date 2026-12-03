/**
 * Unit tests for `create_pglet_db_driver`'s transaction over a stub pglet whose
 * `transaction` runs the callback and then commits — the shape of
 * `@fuzdev/pglet-wasm`'s `transaction()`.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import type { PgletDb } from '@fuzdev/pglet-wasm';

import { create_pglet_db_driver } from '#lib/db/db_pglet.ts';
import { is_transaction_commit_error, TransactionCommitError } from '#lib/db/db.ts';

/** A pglet whose commit throws `commit_error` when given one. */
const create_stub_pglet = (commit_error?: Error): PgletDb =>
	({
		transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
			const result = await callback({ query: async () => ({ rows: [] }) });
			if (commit_error) throw commit_error;
			return result;
		}
	}) as unknown as PgletDb;

describe('create_pglet_db_driver transaction', () => {
	test('a successful transaction returns the callback’s result', async () => {
		const { db } = create_pglet_db_driver(create_stub_pglet());
		assert.strictEqual(await db.transaction(async () => 'done'), 'done');
	});

	test('a throw from the callback is rethrown as it was', async () => {
		const { db } = create_pglet_db_driver(create_stub_pglet());
		const original = new Error('the transaction body failed');
		const err = await assert_rejects(() =>
			db.transaction(async () => {
				throw original;
			})
		);
		assert.strictEqual(err, original);
		assert.isFalse(is_transaction_commit_error(err));
	});

	test('a commit error from a transaction inside the callback is rewrapped plain', async () => {
		const { db } = create_pglet_db_driver(create_stub_pglet());
		const inner = new TransactionCommitError({ cause: new Error('inner COMMIT lost') });
		const err = await assert_rejects(() =>
			db.transaction(async () => {
				throw inner;
			})
		);
		assert.isFalse(is_transaction_commit_error(err), 'it must not pass for the outer commit');
		assert.strictEqual(err.cause, inner);
	});

	test('a failure after the callback returned is the commit step’s', async () => {
		const commit_error = new Error('COMMIT failed');
		const { db } = create_pglet_db_driver(create_stub_pglet(commit_error));
		const err = await assert_rejects(() => db.transaction(async () => 'done'));
		assert.ok(is_transaction_commit_error(err), 'the commit step failed');
		assert.strictEqual(err.cause, commit_error);
	});
});
