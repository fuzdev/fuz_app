/**
 * Small RPC helpers the auth suites share: reading an error's `data.reason`,
 * asserting an answer accepted or unauthenticated, and a minimal `ActionContext` for invoking a handler directly (no
 * dispatcher, stub db).
 *
 * Not itself a test file — no `.test.` infix means vitest does not pick it up.
 *
 * @module
 */

import { assert } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import type { ActionContext } from '#lib/actions/action_types.ts';
import { noop_notification_sender } from '#lib/actions/notification_sender.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import { ERROR_AUTHENTICATION_REQUIRED } from '#lib/http/error_schemas.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import type { rpc_call } from '#lib/testing/rpc_helpers.ts';

/**
 * Read the `reason` string off a JSON-RPC error response, past the
 * `data: unknown` cast.
 */
export const error_reason = (
	res: { ok: false; error: { data?: unknown } } | { ok: true }
): string | undefined => {
	if (res.ok) return undefined;
	return (res.error.data as { reason?: string } | undefined)?.reason;
};

/** What `rpc_call` answers. */
export type RpcAnswer = Awaited<ReturnType<typeof rpc_call>>;

/** Assert the call was accepted, naming the answer when it wasn't. */
export const assert_ok = (answer: RpcAnswer, label: string): void => {
	assert.ok(answer.ok, `${label}: ${JSON.stringify(answer)}`);
};

/** Assert the call was refused as unauthenticated: the status, the code and the reason. */
export const assert_unauthenticated = (answer: RpcAnswer, label: string): void => {
	assert.ok(!answer.ok, `${label} is refused: ${JSON.stringify(answer)}`);
	assert.strictEqual(answer.status, 401, label);
	assert.strictEqual(answer.error.code, JSONRPC_ERROR_CODES.unauthenticated, label);
	assert.deepStrictEqual(answer.error.data, { reason: ERROR_AUTHENTICATION_REQUIRED }, label);
};

const log = new Logger('test', { level: 'off' });

/**
 * Minimal `ActionContext` for invoking a handler directly — a stub db, so the
 * handler must refuse (or finish) before its first query.
 */
export const create_test_action_context = (auth: RequestContext): ActionContext => ({
	auth,
	request_id: 'test',
	db: create_stub_db(),
	pending_effects: [],
	post_commit_effects: [],
	client_ip: 'unknown',
	credential_type: 'session',
	session_hash: null,
	log,
	notify: () => {},
	notification_sender: noop_notification_sender,
	signal: new AbortController().signal
});
