/**
 * Tests for `unauthenticated_error` in actions/perform_action.ts, the one 401 a
 * dead or missing credential gets.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { unauthenticated_error } from '#lib/actions/perform_action.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';

test('unauthenticated_error carries its reason', () => {
	assert.deepStrictEqual(unauthenticated_error(), {
		code: JSONRPC_ERROR_CODES.unauthenticated,
		message: 'unauthenticated',
		data: { reason: 'authentication_required' }
	});
});
