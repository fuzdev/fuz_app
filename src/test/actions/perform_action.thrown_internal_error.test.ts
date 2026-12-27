/**
 * What the dispatcher logs for a JSON-RPC error a handler throws: an
 * `internal_error` names the method on an error line, any other code writes none.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { literal, object, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { perform_action, type PerformActionResult } from '#lib/actions/perform_action.ts';
import { noop_notification_sender } from '#lib/actions/notification_sender.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { Db } from '#lib/db/db.ts';
import { JSONRPC_ERROR_CODES, jsonrpc_errors } from '#lib/http/jsonrpc_errors.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const spec: RequestResponseActionSpec = {
	method: 'throwing_thing',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: fuz_void,
	output: object({ ok: literal(true) }),
	async: true,
	description: 'test — throws'
};

/** Dispatch `spec` with a handler that throws `error`. */
const dispatch = (error: Error): Promise<PerformActionResult> =>
	perform_action(
		{
			action: {
				spec,
				handler: () => {
					throw error;
				}
			},
			raw_params: undefined,
			request_id: 1,
			credential: null,
			client_ip: '127.0.0.1',
			signal: new AbortController().signal,
			notify: () => {}
		},
		{
			record_role_snapshot_refusal: null,
			db: new Db({
				client: { query: () => Promise.reject(new Error('the handler reads no database')) },
				transaction: () => Promise.reject(new Error('the action opens no transaction'))
			}),
			pending_effects: [],
			post_commit_effects: [],
			log: new Logger('test', { level: 'off' }),
			notification_sender: noop_notification_sender,
			action_ip_rate_limiter: null,
			action_account_rate_limiter: null,
			action_mutation_rate_limiter: null,
			action_method_rate_limiters: new Map()
		}
	);

test('a thrown internal_error is answered as written and logged naming the method', async () => {
	expect_logged_error(/unhandled action handler error: throwing_thing \w+: write the ref/);
	const result = await dispatch(jsonrpc_errors.internal_error('write the ref'));
	assert(result.kind === 'error', 'an error answer');
	assert.strictEqual(result.status, 500);
	assert.deepStrictEqual(result.error, {
		code: JSONRPC_ERROR_CODES.internal_error,
		message: 'write the ref'
	});
});

test('another thrown JSON-RPC error is answered and not logged', async () => {
	// an undeclared error line fails the test
	for (const error of [
		jsonrpc_errors.not_found('thing'),
		jsonrpc_errors.timeout(),
		jsonrpc_errors.queue_overflow()
	]) {
		const result = await dispatch(error);
		assert(result.kind === 'error', 'an error answer');
		assert.strictEqual(result.error.code, error.code);
	}
});
