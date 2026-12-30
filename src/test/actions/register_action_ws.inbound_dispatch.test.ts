/**
 * Tests for `register_action_ws`'s bounds on inbound dispatch — how many
 * requests a connection runs at once, and the bytes they hold.
 *
 * @module
 */

import { describe, assert, test, vi } from 'vitest';
import { string, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import {
	ERROR_DUPLICATE_REQUEST_ID,
	MAX_INBOUND_DISPATCHES_PER_CONNECTION,
	WS_INBOUND_CONNECTION_BYTES_OVERFLOW_MESSAGE,
	WS_INBOUND_DISPATCH_OVERFLOW_MESSAGE,
	WS_INBOUND_PROCESS_BYTES_OVERFLOW_MESSAGE
} from '#lib/actions/ws_socket_session.ts';
import type { ActionContext } from '#lib/actions/action_types.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import { DEFAULT_WS_MAX_MESSAGE_BYTES } from '#lib/actions/transports.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import {
	inbound_bytes_budget_per_connection,
	inbound_charge,
	INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN,
	INBOUND_BYTES_BUDGET_PER_PROCESS,
	InboundBytesBudget,
	MAX_JSON_TOKENS
} from '#lib/http/inbound_budget.ts';
import { RateLimiter } from '#lib/rate_limiter.ts';

import { build_harness, parse_json } from './register_action_ws_test_helpers.ts';

describe('register_action_ws inbound dispatch', () => {
	// `hold` runs until its signal aborts (answering 'cancelled') or the test
	// releases every held request (answering 'released'); `quick` answers at
	// once. So "in flight" is a state the test controls, not a race.
	const hold_spec: RequestResponseActionSpec = {
		method: 'hold',
		kind: 'request_response',
		initiator: 'frontend',
		auth: { account: 'required', actor: 'none' },
		side_effects: false,
		input: fuz_void,
		output: string,
		async: true,
		description: 'held until cancelled or released'
	};
	const quick_spec: RequestResponseActionSpec = {
		...hold_spec,
		method: 'quick',
		description: 'answers at once'
	};

	const build_inbound_harness = async (
		opts: {
			action_account_rate_limiter?: RateLimiter;
			rate_limited?: boolean;
			inbound_budget?: InboundBytesBudget;
		} = {}
	) => {
		let release_all!: () => void;
		const released = new Promise<void>((resolve) => {
			release_all = resolve;
		});
		const hold_handler = (_input: unknown, ctx: ActionContext): Promise<string> =>
			new Promise<string>((resolve) => {
				ctx.signal.addEventListener('abort', () => resolve('cancelled'), { once: true });
				void released.then(() => resolve('released'));
			});
		const rate_limit = opts.rate_limited ? ({ rate_limit: 'account' } as const) : {};
		const h = await build_harness({
			handlers: {},
			actions: [
				{ spec: { ...hold_spec, ...rate_limit }, handler: hold_handler },
				{ spec: { ...quick_spec, ...rate_limit }, handler: () => 'quick' }
			],
			action_account_rate_limiter: opts.action_account_rate_limiter,
			inbound_budget: opts.inbound_budget
		});
		await h.on_open();
		const request = (method: 'hold' | 'quick', id: string | number): Promise<void> =>
			h.on_message({ jsonrpc: '2.0', id, method });
		const cancel = (id: string | number): Promise<void> =>
			h.on_message({ jsonrpc: '2.0', method: 'cancel', params: { request_id: id } });
		const frames_for = (id: string | number): Array<any> =>
			h.fake.sends.map(parse_json).filter((frame) => frame.id === id);
		return { h, request, cancel, frames_for, release_all };
	};

	const assert_duplicate_refusal = (frame: any, id: string | number): void => {
		assert.strictEqual(frame.id, id);
		assert.deepStrictEqual(frame.error, {
			code: JSONRPC_ERROR_CODES.invalid_request,
			message: 'invalid request',
			data: { reason: ERROR_DUPLICATE_REQUEST_ID }
		});
	};

	test('a request reusing a live id is refused with that id and not dispatched', async () => {
		const { request, cancel, frames_for } = await build_inbound_harness();

		const first = request('hold', 7);
		await request('quick', 7);
		const refused = frames_for(7);
		assert.strictEqual(refused.length, 1, 'the duplicate is answered once, by the refusal');
		assert_duplicate_refusal(refused[0], 7);

		// the string '7' is another id (SameValueZero), so it dispatches
		await request('quick', '7');
		assert.strictEqual(frames_for('7')[0]?.result, 'quick');

		// the first request kept its cancel entry: a cancel for 7 reaches it
		await cancel(7);
		await first;
		const answered = frames_for(7);
		assert.strictEqual(answered.length, 2);
		assert.strictEqual(answered[1].result, 'cancelled');

		// answered, the id is free again
		await request('quick', 7);
		assert.strictEqual(frames_for(7)[2]?.result, 'quick');
	});

	test('a cancel of an id not in flight is logged escaped', async () => {
		const spy_log = new Logger('test', { level: 'off' });
		const debug = vi.spyOn(spy_log, 'debug');
		const h = await build_harness({ handlers: {}, log: spy_log });
		await h.on_open();
		await h.on_message({
			jsonrpc: '2.0',
			method: 'cancel',
			params: { request_id: 'x\nforged' }
		});
		assert.deepInclude(debug.mock.calls, ['cancel: no pending request for id', 'x\\u000aforged']);
	});

	test('a request answered with an error frees its id', async () => {
		const { h, frames_for } = await build_inbound_harness();
		// `hold` takes no input, so these params fail validation inside `perform_action`
		await h.on_message({ jsonrpc: '2.0', id: 9, method: 'hold', params: { unexpected: true } });
		const refused = frames_for(9);
		assert.strictEqual(refused.length, 1);
		assert.ok(refused[0].error, 'answered with an error');
		assert.notStrictEqual(refused[0].error.data?.reason, ERROR_DUPLICATE_REQUEST_ID);

		// answered, the id is free again — an error answer releases it like a result
		await h.on_message({ jsonrpc: '2.0', id: 9, method: 'quick' });
		assert.strictEqual(frames_for(9)[1]?.result, 'quick');
	});

	test('past the ceiling a request is shed with queue_overflow and the socket keeps serving', async () => {
		const { h, request, cancel, frames_for, release_all } = await build_inbound_harness();
		const held: Array<Promise<void>> = [];
		for (let n = 0; n < MAX_INBOUND_DISPATCHES_PER_CONNECTION; n++) {
			held.push(request('hold', n));
		}

		// a duplicate at the ceiling is refused as a duplicate — that check is first
		await request('hold', 0);
		assert_duplicate_refusal(frames_for(0)[0], 0);

		await request('quick', 'over');
		assert.deepStrictEqual(frames_for('over'), [
			{
				jsonrpc: '2.0',
				id: 'over',
				error: {
					code: JSONRPC_ERROR_CODES.queue_overflow,
					message: WS_INBOUND_DISPATCH_OVERFLOW_MESSAGE
				}
			}
		]);
		assert.strictEqual(
			WS_INBOUND_DISPATCH_OVERFLOW_MESSAGE,
			'too many concurrent requests on this connection',
			'the Rust twin literal'
		);
		assert.strictEqual(h.fake.closes.length, 0, 'shedding never closes the socket');

		// one completion frees one slot
		await cancel(0);
		await held[0];
		assert.strictEqual(frames_for(0)[1]?.result, 'cancelled');
		await request('quick', 'over');
		assert.strictEqual(frames_for('over')[1]?.result, 'quick');

		release_all();
		await Promise.all(held);
		for (let n = 1; n < MAX_INBOUND_DISPATCHES_PER_CONNECTION; n++) {
			assert.strictEqual(frames_for(n)[0]?.result, 'released', `request ${n}`);
		}
	});

	test('the ceiling admits exactly its value', async () => {
		const { request, frames_for } = await build_inbound_harness();
		for (let n = 0; n < MAX_INBOUND_DISPATCHES_PER_CONNECTION - 1; n++) {
			void request('hold', n);
		}
		// the last slot dispatches
		await request('quick', 'last');
		assert.strictEqual(frames_for('last')[0]?.result, 'quick');
		// filled, the next is shed
		void request('hold', 'held');
		await request('quick', 'shed');
		assert.strictEqual(frames_for('shed')[0]?.error?.code, JSONRPC_ERROR_CODES.queue_overflow);
	});

	test('neither refusal charges the action rate limiter', async () => {
		const limiter = new RateLimiter({
			max_attempts: MAX_INBOUND_DISPATCHES_PER_CONNECTION + 1,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: null
		});
		const { request, cancel, frames_for, release_all } = await build_inbound_harness({
			action_account_rate_limiter: limiter,
			rate_limited: true
		});
		const held: Array<Promise<void>> = [];
		for (let n = 0; n < MAX_INBOUND_DISPATCHES_PER_CONNECTION; n++) {
			held.push(request('hold', n));
		}
		// refused, uncharged: a duplicate and an overflow
		await request('hold', 0);
		await request('quick', 'over');
		assert_duplicate_refusal(frames_for(0)[0], 0);
		assert.strictEqual(frames_for('over')[0]?.error?.code, JSONRPC_ERROR_CODES.queue_overflow);

		await cancel(0);
		await held[0];
		// the budget's last attempt — rate_limited had either refusal been charged
		await request('quick', 'last');
		assert.strictEqual(frames_for('last')[0]?.result, 'quick');

		release_all();
		await Promise.all(held);
	});

	/**
	 * A request for `method` padded with whitespace to `size` UTF-8 bytes, and
	 * its charge: the object, the `jsonrpc` key and value, the `id` key and
	 * value, the `method` key and value — seven tokens.
	 */
	const padded = (
		method: 'hold' | 'quick',
		id: number,
		size: number
	): { text: string; charge: number } => {
		const bare = `{"jsonrpc":"2.0","id":${id},"method":"${method}"}`;
		return {
			text: bare.slice(0, -1) + ' '.repeat(size - bare.length) + '}',
			charge: inbound_charge(size, 7)
		};
	};

	test('a frame past the token cap is answered parse_error unparsed', async () => {
		const { h } = await build_inbound_harness();
		await h.on_message(
			`{"jsonrpc":"2.0","id":1,"method":"quick","params":{"x":[${Array(MAX_JSON_TOKENS)
				.fill('0')
				.join(',')}]}}`
		);
		assert.deepStrictEqual(parse_json(h.fake.sends.at(-1)!), {
			jsonrpc: '2.0',
			id: null,
			error: { code: JSONRPC_ERROR_CODES.parse_error, message: 'parse error' }
		});
		assert.strictEqual(h.fake.closes.length, 0);
	});

	test('past the socket byte budget a request is shed with queue_overflow, and completion credits it', async () => {
		const budget = new InboundBytesBudget();
		const { h, cancel, frames_for, release_all } = await build_inbound_harness({
			inbound_budget: budget
		});
		const size = Math.floor(DEFAULT_WS_MAX_MESSAGE_BYTES * 0.95);
		const { charge } = padded('hold', 0, size);
		const socket_budget = inbound_bytes_budget_per_connection(DEFAULT_WS_MAX_MESSAGE_BYTES);
		assert.strictEqual(socket_budget, INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN);
		const fits = Math.floor(socket_budget / charge);
		const held: Array<Promise<void>> = [];
		for (let n = 0; n < fits; n++) held.push(h.on_message(padded('hold', n, size).text));
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS - fits * charge);

		await h.on_message(padded('quick', fits, size).text);
		assert.deepStrictEqual(frames_for(fits), [
			{
				jsonrpc: '2.0',
				id: fits,
				error: {
					code: JSONRPC_ERROR_CODES.queue_overflow,
					message: WS_INBOUND_CONNECTION_BYTES_OVERFLOW_MESSAGE
				}
			}
		]);
		assert.strictEqual(
			WS_INBOUND_CONNECTION_BYTES_OVERFLOW_MESSAGE,
			'too many request bytes in flight on this connection',
			'the Rust twin literal'
		);
		assert.strictEqual(h.fake.closes.length, 0, 'shedding never closes the socket');
		// the shed charged nothing
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS - fits * charge);
		// a small request still fits beside them
		await h.on_message({ jsonrpc: '2.0', id: 'small', method: 'quick' });
		assert.strictEqual(frames_for('small')[0]?.result, 'quick');

		// a cancelled request is credited back, so the same request fits now
		await cancel(0);
		await held[0];
		await h.on_message(padded('quick', fits, size).text);
		assert.strictEqual(frames_for(fits)[1]?.result, 'quick');

		release_all();
		await Promise.all(held);
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});

	test('past the server byte budget a request is shed with queue_overflow, and completion releases it', async () => {
		const budget = new InboundBytesBudget();
		const small = padded('hold', 0, 100);
		// leave room for exactly two requests
		const hog = budget.try_charge(INBOUND_BYTES_BUDGET_PER_PROCESS - 2 * small.charge);
		assert.ok(hog);
		const { h, frames_for, release_all } = await build_inbound_harness({
			inbound_budget: budget
		});
		const held = [
			h.on_message(padded('hold', 0, 100).text),
			h.on_message(padded('hold', 1, 100).text)
		];
		assert.strictEqual(budget.available, 0);
		await h.on_message(padded('quick', 2, 100).text);
		assert.deepStrictEqual(frames_for(2), [
			{
				jsonrpc: '2.0',
				id: 2,
				error: {
					code: JSONRPC_ERROR_CODES.queue_overflow,
					message: WS_INBOUND_PROCESS_BYTES_OVERFLOW_MESSAGE
				}
			}
		]);
		assert.strictEqual(
			WS_INBOUND_PROCESS_BYTES_OVERFLOW_MESSAGE,
			'too many request bytes in flight on this server',
			'the Rust twin literal'
		);
		// over the budget, an unknown method is shed too — the charge comes first
		await h.on_message(padded('quick', 3, 100).text.replace('"quick"', '"nope!"'));
		assert.strictEqual(frames_for(3)[0]?.error?.code, JSONRPC_ERROR_CODES.queue_overflow);
		assert.strictEqual(h.fake.closes.length, 0);

		release_all();
		await Promise.all(held);
		assert.strictEqual(budget.available, 2 * small.charge);
		hog.release();
		// an unknown method's charge is credited at once
		await h.on_message({ jsonrpc: '2.0', id: 4, method: 'nope' });
		assert.strictEqual(frames_for(4)[0]?.error?.code, JSONRPC_ERROR_CODES.method_not_found);
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});

	test('a socket that closes credits what its requests held', async () => {
		const budget = new InboundBytesBudget();
		const { h } = await build_inbound_harness({ inbound_budget: budget });
		const held = [
			h.on_message(padded('hold', 0, 500).text),
			h.on_message(padded('hold', 1, 500).text)
		];
		assert.isBelow(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
		await h.on_close();
		await Promise.all(held);
		assert.strictEqual(budget.available, INBOUND_BYTES_BUDGET_PER_PROCESS);
	});
});
