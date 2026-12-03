/**
 * PGlite driver adapter for `Db`.
 *
 * Provides `create_pglite_db()` to construct a `Db` backed by `@electric-sql/pglite`.
 * Only imports PGlite types — the actual package is dynamically imported
 * by callers (e.g., `create_db`) that construct the `PGlite` instance.
 *
 * @module
 */

import type { PGlite } from '@electric-sql/pglite';

import {
	assert_transaction_not_aborted,
	Db,
	no_nested_transaction,
	to_transaction_callback_error,
	TransactionCommitError,
	type DbDriverResult
} from './db.ts';

/**
 * Create a transaction implementation for PGlite.
 *
 * Delegates to PGlite's native `transaction()` method, keeping the error `fn`
 * threw: PGlite's own `ROLLBACK` on throw, when it fails too (an instance
 * closed or aborted mid-transaction), would replace it with its own. Once
 * `fn` returns, a transaction a swallowed statement error aborted throws
 * (`assert_transaction_not_aborted`), since PGlite's `COMMIT` would roll it
 * back and resolve. A rejection after that is the commit step's, thrown as a
 * `TransactionCommitError`; a throw from `fn` is rethrown as it was
 * (`to_transaction_callback_error`).
 */
const create_pglite_transaction =
	(pglite: PGlite) =>
	async <T>(fn: (tx_db: Db) => Promise<T>): Promise<T> => {
		let thrown: { err: unknown } | undefined;
		let returned = false;
		try {
			return await pglite.transaction(async (tx) => {
				try {
					const tx_db = new Db({ client: tx, transaction: no_nested_transaction });
					const result = await fn(tx_db);
					await assert_transaction_not_aborted(tx_db);
					returned = true;
					return result;
				} catch (err) {
					thrown = { err };
					throw err;
				}
			});
		} catch (err) {
			if (thrown) throw to_transaction_callback_error(thrown.err);
			if (returned) throw new TransactionCommitError({ cause: err });
			throw err;
		}
	};

/**
 * Create a `Db` backed by a `PGlite` instance.
 *
 * Delegates transactions to PGlite's native `transaction()` method.
 *
 * @param pglite - an already-constructed `PGlite` instance
 * @returns the `Db` instance and a `close` callback bound to `pglite.close()`
 */
export const create_pglite_db = (pglite: PGlite): DbDriverResult => ({
	db: new Db({ client: pglite, transaction: create_pglite_transaction(pglite) }),
	close: () => pglite.close()
});
