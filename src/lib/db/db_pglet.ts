/**
 * pglet driver adapter for `Db`.
 *
 * `create_pglet_instance` creates an in-memory instance, and
 * `create_pglet_db_driver` a `Db` over one. `@fuzdev/pglet-wasm` is imported
 * dynamically, so it stays an optional peer.
 *
 * @module
 */

import type { CoercionOptions, PgletDb } from '@fuzdev/pglet-wasm';

import {
	assert_transaction_not_aborted,
	Db,
	no_nested_transaction,
	to_transaction_callback_error,
	TransactionCommitError,
	type DbDriverResult
} from './db.ts';

/**
 * The value coercion fuz_app creates every pglet instance with: int8 as a JS
 * number, as `pg` reads it after `register_pg_type_parsers`, where pglet's
 * default is `bigint`. A value past 2^53 can round silently.
 */
export const PGLET_COERCION: CoercionOptions = { int8: 'number' };

/**
 * Create a fresh, empty in-memory pglet instance with `PGLET_COERCION`, for
 * `create_pglet_db_driver` to wrap. Loads `@fuzdev/pglet-wasm` on demand.
 */
export const create_pglet_instance = async (): Promise<PgletDb> => {
	const pglet_wasm = await import('@fuzdev/pglet-wasm');
	// the browser entry loads its wasm here; the Node entry already has
	await pglet_wasm.init();
	return pglet_wasm.create_pglet_db({ coercion: PGLET_COERCION });
};

/**
 * Create a transaction implementation for pglet.
 *
 * Delegates to the adapter's single-flight `transaction()` (`BEGIN` / `COMMIT`,
 * `ROLLBACK` on throw). Once `fn` returns, a transaction a swallowed statement
 * error aborted throws (`assert_transaction_not_aborted`). A rejection after
 * that is the commit step's, thrown as a `TransactionCommitError`; a throw from
 * `fn` is rethrown as it was (`to_transaction_callback_error`).
 */
const create_pglet_transaction =
	(pglet: PgletDb) =>
	async <T>(fn: (tx_db: Db) => Promise<T>): Promise<T> => {
		let returned = false;
		try {
			return await pglet.transaction(async (tx) => {
				const tx_db = new Db({ client: tx, transaction: no_nested_transaction });
				const result = await fn(tx_db);
				await assert_transaction_not_aborted(tx_db);
				returned = true;
				return result;
			});
		} catch (err) {
			if (returned) throw new TransactionCommitError({ cause: err });
			throw to_transaction_callback_error(err);
		}
	};

/**
 * Create a `Db` backed by a pglet instance. Its `close` closes the instance.
 *
 * Create the instance with `create_pglet_instance` (or with `PGLET_COERCION`),
 * or int8 reads as a `bigint`.
 *
 * Named `_driver` to stay clear of `@fuzdev/pglet-wasm`'s own `create_pglet_db`,
 * which creates the instance this wraps.
 */
export const create_pglet_db_driver = (pglet: PgletDb): DbDriverResult => ({
	db: new Db({ client: pglet, transaction: create_pglet_transaction(pglet) }),
	close: () => pglet.close()
});
