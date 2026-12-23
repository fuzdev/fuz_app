/**
 * Tests for `assert_no_error_info_leakage` over a value that isn't an object.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { assert_no_error_info_leakage } from '#lib/testing/integration_helpers.ts';

describe('assert_no_error_info_leakage', () => {
	test('passes an absent field, which has no JSON text to check', () => {
		const error: { code: number; data?: unknown } = { code: -32001 };
		assert_no_error_info_leakage(error.data, 'error.data');
		assert_no_error_info_leakage(null, 'error.data');
	});

	test('still checks the text of a string', () => {
		assert.throws(
			() => assert_no_error_info_leakage('/app/node_modules/x/index.js', 'error.message'),
			/error\.message: error response contains node_modules path/
		);
	});
});
