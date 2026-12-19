/**
 * The pure review rule in `db/cell_review.ts`: the audience allowlist
 * `cell_grant_create` refuses a grant by. The SQL review rules are held
 * by the queries that embed them (`db/cell_queries.review.db.test.ts`,
 * `db/cell_queries.for_viewer.db.test.ts`). Twin of the Rust
 * `fuz_cell::cell_review` tables.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { cell_review_admits_audience } from '#lib/db/cell_review.ts';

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
});
