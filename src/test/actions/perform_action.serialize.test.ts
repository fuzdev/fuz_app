/**
 * `serialize_action_result`'s envelope for a result with no JSON form.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { serialize_action_result } from '#lib/actions/perform_action.ts';
import { is_jsonrpc_error_response, is_jsonrpc_response } from '#lib/http/jsonrpc_helpers.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const log = new Logger('[serialize-action-result-test]', { level: 'off' });

test('an undefined result is sent as null, since a success envelope needs its result key', () => {
	const { body, status } = serialize_action_result(
		1,
		{ kind: 'ok', result: undefined },
		'probe',
		log
	);
	const envelope: unknown = JSON.parse(body);
	assert.deepStrictEqual(envelope, { jsonrpc: '2.0', id: 1, result: null });
	assert.isTrue(is_jsonrpc_response(envelope));
	assert.strictEqual(status, 200);
});

test.each([
	['a function', () => 1],
	['a symbol', Symbol('s')],
	['an object whose toJSON returns undefined', { toJSON: () => undefined }]
])('%s, which JSON drops, answers internal_error and is logged', (_label, value) => {
	expect_logged_error('action result is not serializable: probe');
	const { body, status } = serialize_action_result(1, { kind: 'ok', result: value }, 'probe', log);
	const envelope: unknown = JSON.parse(body);
	assert.isTrue(is_jsonrpc_error_response(envelope));
	assert.strictEqual((envelope as any).error.code, JSONRPC_ERROR_CODES.internal_error);
	assert.strictEqual((envelope as any).id, 1);
	assert.strictEqual(status, 500);
});

test('a result JSON has a form for is sent as it is', () => {
	for (const value of [null, 0, '', false, [], {}, { toJSON: () => null }]) {
		const { body, status } = serialize_action_result(
			'id',
			{ kind: 'ok', result: value },
			'probe',
			log
		);
		assert.deepStrictEqual(JSON.parse(body), {
			jsonrpc: '2.0',
			id: 'id',
			result: JSON.parse(JSON.stringify(value))
		});
		assert.strictEqual(status, 200);
	}
});
