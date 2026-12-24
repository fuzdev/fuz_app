/**
 * Tests for `rate_limited_wait_ms`, the wait a `rate_limited` refusal asks for.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import {
	RATE_LIMITED_RETRY_AFTER_FALLBACK_SECONDS,
	rate_limited_wait_ms
} from '#lib/actions/ws_request_rpc.ts';
import { jsonrpc_error_messages } from '#lib/http/jsonrpc_errors.ts';

const wait_for = (retry_after: unknown): number | null =>
	rate_limited_wait_ms(jsonrpc_error_messages.rate_limited(undefined, { retry_after }));

describe('rate_limited_wait_ms', () => {
	test('reads retry_after as seconds', () => {
		assert.strictEqual(wait_for(30), 30_000);
	});

	test('falls back when retry_after is not a positive finite number', () => {
		for (const retry_after of [undefined, '30', 0, -1, Number.NaN, Infinity]) {
			assert.strictEqual(
				wait_for(retry_after),
				RATE_LIMITED_RETRY_AFTER_FALLBACK_SECONDS * 1000,
				String(retry_after)
			);
		}
	});

	test('a retry_after past the longest timer delay is capped at it', () => {
		// 2³¹ − 1 ms: a timer set for longer fires at once
		assert.strictEqual(wait_for(2_147_483), 2_147_483_000);
		assert.strictEqual(wait_for(2_147_484), 2_147_483_647);
		assert.strictEqual(wait_for(Number.MAX_VALUE), 2_147_483_647);
	});

	test('answers null for another refusal', () => {
		assert.isNull(rate_limited_wait_ms(jsonrpc_error_messages.internal_error()));
	});
});
