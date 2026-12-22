/**
 * Tests for `register_action_ws`'s per-action rate limit.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { Hono } from 'hono';
import { object, string } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { register_action_ws } from '#lib/actions/register_action_ws.ts';
import { noop_notification_sender } from '#lib/actions/notification_sender.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';
import { RateLimiter } from '#lib/rate_limiter.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import { create_stub_upgrade } from '#lib/testing/ws_round_trip.ts';

import { build_harness, parse_json } from './register_action_ws_test_helpers.ts';

const log = new Logger('test', { level: 'off' });

describe('register_action_ws rate limit', () => {
	const make_limiter = (max_attempts: number): RateLimiter =>
		new RateLimiter({
			max_attempts,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: null
		});

	const account_keyed_spec: RequestResponseActionSpec = {
		method: 'throttled_echo',
		kind: 'request_response',
		initiator: 'frontend',
		auth: { account: 'required', actor: 'none' },
		side_effects: false,
		input: object({ value: string }),
		output: object({ value: string }),
		async: true,
		description: 'Account-keyed throttled echo',
		rate_limit: 'account'
	};

	test('registration rejects public + account', () => {
		const stub = create_stub_upgrade();
		const bad_spec: RequestResponseActionSpec = {
			...account_keyed_spec,
			auth: { account: 'none', actor: 'none' }
		};
		const stub_db = create_stub_db();
		assert.throws(
			() =>
				register_action_ws({
					record_role_snapshot_refusal: null,
					inbound_budget: new InboundBytesBudget(),
					notification_sender: noop_notification_sender,
					action_ip_rate_limiter: null,
					action_account_rate_limiter: null,
					action_mutation_rate_limiter: null,
					action_method_rate_limiters: new Map(),
					path: '/ws',
					connection_closer: null,
					request_tracker: null,
					app: new Hono(),
					upgradeWebSocket: stub.upgradeWebSocket,
					allowed_origins: [],
					actions: [{ spec: bad_spec, handler: () => ({ value: 'x' }) }],
					db: stub_db,
					receive_timeout: null,
					log
				}),
			/auth\.account !== 'required'.*account-keyed/
		);
	});

	test('account limiter blocks once exhausted', async () => {
		const limiter = make_limiter(2);
		const h = await build_harness({
			handlers: {},
			actions: [{ spec: account_keyed_spec, handler: (input) => input }],
			action_account_rate_limiter: limiter
		});
		await h.on_open();

		const send = (id: number) =>
			h.on_message({ jsonrpc: '2.0', method: 'throttled_echo', params: { value: 'x' }, id });

		await send(1);
		await send(2);
		await send(3);

		assert.strictEqual(h.fake.sends.length, 3);
		const r1 = parse_json(h.fake.sends[0]!);
		const r2 = parse_json(h.fake.sends[1]!);
		const r3 = parse_json(h.fake.sends[2]!);
		assert.strictEqual(r1.result?.value, 'x');
		assert.strictEqual(r2.result?.value, 'x');
		assert.strictEqual(r3.error?.code, JSONRPC_ERROR_CODES.rate_limited);
		assert.strictEqual(typeof r3.error?.data?.retry_after, 'number');
	});

	// The limiter runs ahead of param validation, matching the Rust
	// dispatcher: malformed calls are charged too.
	test('malformed params still charge the budget — third call is rate_limited', async () => {
		const limiter = make_limiter(2);
		const h = await build_harness({
			handlers: {},
			actions: [{ spec: account_keyed_spec, handler: (input) => input }],
			action_account_rate_limiter: limiter
		});
		await h.on_open();

		// `value` must be a string — every call is malformed.
		const send = (id: number) =>
			h.on_message({ jsonrpc: '2.0', method: 'throttled_echo', params: { value: 42 }, id });

		await send(1);
		await send(2);
		await send(3);

		assert.strictEqual(h.fake.sends.length, 3);
		assert.strictEqual(
			parse_json(h.fake.sends[0]!).error?.code,
			JSONRPC_ERROR_CODES.invalid_params
		);
		assert.strictEqual(
			parse_json(h.fake.sends[1]!).error?.code,
			JSONRPC_ERROR_CODES.invalid_params
		);
		assert.strictEqual(parse_json(h.fake.sends[2]!).error?.code, JSONRPC_ERROR_CODES.rate_limited);
	});

	test('malformed params on a non-limited spec are still invalid_params', async () => {
		const limiter = make_limiter(1);
		const h = await build_harness({
			handlers: { echo: (input) => input },
			action_account_rate_limiter: limiter
		});
		await h.on_open();

		const send = (id: number) =>
			h.on_message({ jsonrpc: '2.0', method: 'echo', params: { value: 42 }, id });

		await send(1);
		await send(2);
		await send(3);

		assert.strictEqual(h.fake.sends.length, 3);
		for (const sent of h.fake.sends) {
			assert.strictEqual(parse_json(sent).error?.code, JSONRPC_ERROR_CODES.invalid_params);
		}
	});

	test('action without rate_limit is unaffected', async () => {
		const limiter = make_limiter(1);
		const h = await build_harness({
			handlers: { echo: (input) => input },
			action_account_rate_limiter: limiter
		});
		await h.on_open();

		const send = (id: number) =>
			h.on_message({ jsonrpc: '2.0', method: 'echo', params: { value: 'x' }, id });

		await send(1);
		await send(2);
		// echo_spec has no rate_limit declared — both succeed
		assert.strictEqual(h.fake.sends.length, 2);
		assert.strictEqual(parse_json(h.fake.sends[0]!).result?.value, 'x');
		assert.strictEqual(parse_json(h.fake.sends[1]!).result?.value, 'x');
	});
});
