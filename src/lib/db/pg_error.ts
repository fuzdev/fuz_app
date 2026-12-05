/**
 * PostgreSQL error utilities.
 *
 * Works with both `pg` and `@electric-sql/pglite` — both set `.code`
 * on error objects using standard PostgreSQL error codes.
 *
 * @module
 */

import { is_db_checkout_error } from './db_checkout_error.ts';
import { is_transaction_commit_error } from './db.ts';

/** How many wrappers `pg_error_code` reads through before giving up. */
const PG_ERROR_UNWRAP_DEPTH_MAX = 8;

/**
 * Extract the error-code string from a caught error, for SQLSTATE checks.
 *
 * A failed pool checkout (`DbCheckoutError`) is read through to its cause, so
 * a connect the server refused (`3D000` for a missing database, `28P01` for a
 * bad password) keeps its code. So is a failed commit
 * (`TransactionCommitError`), so a commit that timed out still answers 503,
 * and the plain error `to_transaction_callback_error` wraps one in, so a
 * transaction's commit timing out inside another's callback does too. The
 * wrappers are read through in a loop, in any nesting.
 *
 * Other error families also carry string `code`s (Node FS errors:
 * `ENOENT`, `ENOSPC`, …) — compare the result against specific SQLSTATE
 * values, never against truthiness.
 *
 * @param error - the caught error
 * @returns the `code` string, or `null` when the value isn't an `Error`
 * or carries no string `code`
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
 *
 * @param error - the caught error
 * @returns `true` for a timed-out statement
 */
export const is_pg_timeout = (error: unknown): boolean => {
	const code = pg_error_code(error);
	return code === '57014' || code === '55P03';
};

/**
 * Whether a caught error is a transaction Postgres ended to break a deadlock
 * (`40P01`). A request surface answers it as the database unavailable —
 * retryable, and no fault of the request — with no retry in the server. Twin
 * of the Rust `fuz_db::is_db_deadlock_in_chain`.
 *
 * @param error - the caught error
 * @returns `true` for a deadlock's victim
 */
export const is_pg_deadlock = (error: unknown): boolean => pg_error_code(error) === '40P01';

/**
 * Whether a caught error is the database being unavailable to a request, which
 * every surface answers with a 503: a failed checkout (`DbCheckoutError`), a
 * timed-out statement (`is_pg_timeout`), or a deadlock's victim
 * (`is_pg_deadlock`). Twin of the Rust `fuz_db::is_db_unavailable_in_chain`.
 *
 * @param error - the caught error
 * @returns `true` when the request should answer 503
 */
export const is_db_unavailable_error = (error: unknown): boolean =>
	is_db_checkout_error(error) || is_pg_timeout(error) || is_pg_deadlock(error);

/**
 * Check if an error is a PostgreSQL unique constraint violation (error code 23505).
 *
 * @param error - the caught error
 * @returns `true` if the error is a unique constraint violation
 */
export const is_pg_unique_violation = (error: unknown): boolean => pg_error_code(error) === '23505';
