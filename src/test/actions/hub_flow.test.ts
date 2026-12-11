/**
 * Tests for `actions/hub_flow.ts` — a batch's answers by place. The twin of
 * the Rust `fuz_actions` `hub_flow` unit tests.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { admit_in_place } from '#lib/actions/hub_flow.ts';

describe('admit_in_place', () => {
	test('admitted answers land at their places', () => {
		const answers = admit_in_place(['a', null, 'b', null, 'c'], (allowed) => {
			assert.deepEqual(allowed, ['a', 'b', 'c']);
			return [1, null, 3];
		});
		assert.deepEqual(answers, [1, null, null, null, 3]);
	});

	test('an empty or all-denied batch admits nothing', () => {
		assert.deepEqual(
			admit_in_place([], (allowed) => [allowed.length]),
			[]
		);
		assert.deepEqual(
			admit_in_place([null, null], (allowed) => {
				assert.strictEqual(allowed.length, 0);
				return [];
			}),
			[null, null]
		);
	});

	test('the admit’s throw is thrown', () => {
		assert.throws(
			() =>
				admit_in_place(['a'], () => {
					throw new Error('limit');
				}),
			/limit/
		);
	});
});
