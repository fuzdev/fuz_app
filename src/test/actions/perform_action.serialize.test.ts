/**
 * `serialize_action_result`'s envelope for a result with no JSON form.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { serialize_action_result } from '#lib/actions/perform_action.ts';
import { is_jsonrpc_response } from '#lib/http/jsonrpc_helpers.ts';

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
