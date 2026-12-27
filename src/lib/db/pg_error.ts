/**
 * Classifies a caught driver error by its SQLSTATE, which `pg`, PGlite, and pglet
 * each set as the error's `code`.
 *
 * @module
 */

import { is_db_checkout_error } from './db_checkout_error.ts';
import { is_transaction_commit_error } from './db.ts';

/** How many wrappers `pg_error_code` reads through before giving up. */
const PG_ERROR_UNWRAP_DEPTH_MAX = 8;

/**
 * The `code` string of a caught error, for SQLSTATE checks, or `null` when the
 * value isn't an `Error` or has no string `code`.
 *
 * Compare the result with specific SQLSTATEs, never for truthiness: other errors
 * have a string `code` too, such as Node's `ENOENT`.
 *
 * Three wrappers are read through to the driver's error, in any nesting: a failed
 * checkout (`DbCheckoutError`), a failed commit (`TransactionCommitError`), and the
 * plain error `to_transaction_callback_error` wraps a failed commit in. An `Error`
 * with any other `cause` isn't.
 */
export const pg_error_code = (error: unknown): string | null => {
	let err = error;
	// bounded, so a cyclic `cause` chain can't loop forever
	for (let depth = 0; depth < PG_ERROR_UNWRAP_DEPTH_MAX; depth++) {
		if (is_db_checkout_error(err) || is_transaction_commit_error(err)) {
			err = (err as Error).cause;
		} else if (err instanceof Error && is_transaction_commit_error(err.cause)) {
			err = err.cause;
		} else {
			break;
		}
	}
	return err instanceof Error &&
		'code' in err &&
		typeof (err as { code: unknown }).code === 'string'
		? (err as { code: string }).code
		: null;
};

/**
 * Whether a caught error is a statement Postgres ended for taking too long:
 * `57014` (`statement_timeout`, or a cancel) or `55P03` (`lock_timeout`, or a
 * `NOWAIT` refusal). Twin of the Rust `fuz_db::is_db_timeout_in_chain`.
 */
export const is_pg_timeout = (error: unknown): boolean => {
	const code = pg_error_code(error);
	return code === '57014' || code === '55P03';
};

/**
 * Whether a caught error is a transaction Postgres ended to break a deadlock
 * (`40P01`). The server answers it as unavailable and doesn't retry it. Twin of
 * the Rust `fuz_db::is_db_deadlock_in_chain`.
 */
export const is_pg_deadlock = (error: unknown): boolean => pg_error_code(error) === '40P01';

/**
 * Whether a caught error is the database being unavailable to a request, answered
 * as `service_unavailable` (a 503 over HTTP): a failed checkout
 * (`DbCheckoutError`), a timed-out statement (`is_pg_timeout`), or a deadlock's
 * victim (`is_pg_deadlock`). Twin of the Rust `fuz_db::is_db_unavailable_in_chain`.
 */
export const is_db_unavailable_error = (error: unknown): boolean =>
	is_db_checkout_error(error) || is_pg_timeout(error) || is_pg_deadlock(error);

/** Whether a caught error is a unique constraint violation (`23505`). */
export const is_pg_unique_violation = (error: unknown): boolean => pg_error_code(error) === '23505';

/**
 * Whether a caught error is a refusal by a foreign key, such as deleting a row others
 * reference: `23503` (`foreign_key_violation`) or `23001` (`restrict_violation`).
 *
 * Both are matched because which one an `ON DELETE RESTRICT` raises depends on the
 * engine: `23001` on PostgreSQL 18, PGlite and pglet, `23503` on an earlier
 * PostgreSQL. Twin of the Rust `fuz_db::is_pg_foreign_key_violation`.
 */
export const is_pg_foreign_key_violation = (error: unknown): boolean => {
	const code = pg_error_code(error);
	return code === '23503' || code === '23001';
};
