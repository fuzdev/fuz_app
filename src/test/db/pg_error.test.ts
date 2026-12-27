import { describe, assert, test } from 'vitest';

import {
	pg_error_code,
	is_db_unavailable_error,
	is_pg_deadlock,
	is_pg_foreign_key_violation,
	is_pg_timeout,
	is_pg_unique_violation
} from '#lib/db/pg_error.ts';
import { DbCheckoutError } from '#lib/db/db_checkout_error.ts';
import { to_transaction_callback_error, TransactionCommitError } from '#lib/db/db.ts';

/** Build an `Error` carrying a `code` property, the shape `pg`/PGlite throw. */
const error_with_code = (code: unknown): Error => Object.assign(new Error('pg error'), { code });

describe('pg_error_code', () => {
	test('extracts the code string from a pg-shaped error', () => {
		assert.strictEqual(pg_error_code(error_with_code('23505')), '23505');
		assert.strictEqual(pg_error_code(error_with_code('22P02')), '22P02');
	});

	test('non-SQLSTATE string codes pass through — callers compare against specific values', () => {
		// Node FS errors carry string codes too; the extractor doesn't
		// distinguish, so a truthiness check at a call site would be a bug.
		assert.strictEqual(pg_error_code(error_with_code('ENOSPC')), 'ENOSPC');
	});

	test('reads a failed checkout through to the connect error that caused it', () => {
		const err = new DbCheckoutError({ cause: error_with_code('3D000') });
		assert.strictEqual(pg_error_code(err), '3D000');
		assert.isNull(pg_error_code(new DbCheckoutError({ cause: new Error('timeout') })));
	});

	test('reads a failed commit through to the driver error, nested in another callback too', () => {
		const commit_error = new TransactionCommitError({ cause: error_with_code('57014') });
		assert.strictEqual(pg_error_code(commit_error), '57014');
		const nested = to_transaction_callback_error(commit_error);
		assert.strictEqual(pg_error_code(nested), '57014');
		assert.ok(is_pg_timeout(nested), 'a nested commit timeout still answers 503');
		assert.isNull(
			pg_error_code(Object.assign(new Error('plain'), { cause: error_with_code('57014') })),
			'a plain cause chain is not read through'
		);
	});

	test('returns null for non-errors and errors without a string code', () => {
		assert.isNull(pg_error_code(new Error('plain')));
		assert.isNull(pg_error_code(error_with_code(23505)));
		assert.isNull(pg_error_code(error_with_code(undefined)));
		assert.isNull(pg_error_code('23505'));
		assert.isNull(pg_error_code(null));
		assert.isNull(pg_error_code(undefined));
	});
});

describe('is_pg_unique_violation', () => {
	test('matches only SQLSTATE 23505', () => {
		assert.isTrue(is_pg_unique_violation(error_with_code('23505')));
		assert.isFalse(is_pg_unique_violation(error_with_code('23503')));
		assert.isFalse(is_pg_unique_violation(new Error('plain')));
		assert.isFalse(is_pg_unique_violation(null));
	});
});

describe('is_pg_foreign_key_violation', () => {
	test('matches 23503 and 23001, which an engine picks between for one refusal', () => {
		assert.isTrue(is_pg_foreign_key_violation(error_with_code('23503')));
		assert.isTrue(is_pg_foreign_key_violation(error_with_code('23001')));
		assert.isFalse(is_pg_foreign_key_violation(error_with_code('23505')));
		assert.isFalse(is_pg_foreign_key_violation(new Error('plain')));
		assert.isFalse(is_pg_foreign_key_violation(null));
	});

	test('reads a failed commit through to a deferred constraint', () => {
		const commit_error = new TransactionCommitError({ cause: error_with_code('23503') });
		assert.isTrue(is_pg_foreign_key_violation(to_transaction_callback_error(commit_error)));
	});
});

describe('is_pg_deadlock', () => {
	test('matches only SQLSTATE 40P01, and reads as the database unavailable', () => {
		assert.isTrue(is_pg_deadlock(error_with_code('40P01')));
		assert.isTrue(is_db_unavailable_error(error_with_code('40P01')));
		assert.isFalse(is_pg_timeout(error_with_code('40P01')), 'not a timeout');
		assert.isFalse(is_pg_deadlock(error_with_code('40001')));
		assert.isFalse(is_db_unavailable_error(error_with_code('40001')));
		assert.isFalse(is_pg_deadlock(new Error('plain')));
	});

	test('reads a failed commit through to the deadlock', () => {
		const commit_error = new TransactionCommitError({ cause: error_with_code('40P01') });
		assert.isTrue(is_db_unavailable_error(to_transaction_callback_error(commit_error)));
	});
});
