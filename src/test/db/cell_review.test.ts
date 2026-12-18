/**
 * The pure review rules in `db/cell_review.ts`: the audience allowlist
 * `cell_grant_create` refuses a grant by, which verdicts decide which marker,
 * and the default outcome of a cell's decisions. The SQL review rules are held
 * by the queries that embed them (`db/cell_queries.review.db.test.ts`,
 * `db/cell_queries.for_viewer.db.test.ts`). Twin of the Rust
 * `fuz_cell::cell_review` tables.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	cell_review_admits_audience,
	cell_review_is_decidable,
	cell_review_outcome
} from '#lib/db/cell_review.ts';

describe('cell_review', () => {
	test('audience admission is an allowlist over unreviewed and admitted', () => {
		assert.isTrue(cell_review_admits_audience(null));
		assert.isTrue(cell_review_admits_audience('admitted'));
		assert.isFalse(cell_review_admits_audience('pending'));
		assert.isFalse(cell_review_admits_audience('rejected'));
		assert.isFalse(cell_review_admits_audience('approved'));
		assert.isFalse(cell_review_admits_audience('Admitted'));
		assert.isFalse(cell_review_admits_audience(''));
	});

	test('a verdict decides pending, and a reject admitted', () => {
		for (const verdict of ['admit', 'reject'] as const) {
			assert.isTrue(cell_review_is_decidable('pending', verdict), verdict);
			assert.isFalse(cell_review_is_decidable(null, verdict), verdict);
			assert.isFalse(cell_review_is_decidable('rejected', verdict), verdict);
		}
		assert.isFalse(cell_review_is_decidable('admitted', 'admit'));
		assert.isTrue(cell_review_is_decidable('admitted', 'reject'));
	});

	test('the default outcome: the latest verdict decides, none is pending', () => {
		assert.strictEqual(cell_review_outcome([]), 'pending');
		assert.strictEqual(cell_review_outcome([{ verdict: 'admit' }]), 'admitted');
		assert.strictEqual(cell_review_outcome([{ verdict: 'reject' }]), 'rejected');
		assert.strictEqual(
			cell_review_outcome([{ verdict: 'reject' }, { verdict: 'admit' }]),
			'admitted'
		);
		assert.strictEqual(
			cell_review_outcome([{ verdict: 'admit' }, { verdict: 'reject' }]),
			'rejected'
		);
	});
});
