/**
 * Tests for action_dispatcher.ts — ActionDispatcher send and receive.
 *
 * @module
 */

import { describe, assert, test, vi, afterEach } from 'vitest';
import {
	literal,
	number,
	object,
	optional,
	string,
	void as fuz_void
} from '@fuzdev/fuz_schema/schema.ts';

import { ActionDispatcher } from '#lib/actions/action_dispatcher.ts';
import { Transports, type Transport } from '#lib/actions/transports.ts';
import {
	console_action_log,
	resolve_action_log,
	type ActionLog
} from '#lib/actions/action_event_types.ts';
import type { ActionSpecUnion } from '#lib/actions/action_spec.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import {
	JSONRPC_ERROR_CODES,
	jsonrpc_error_messages,
	jsonrpc_errors,
	register_jsonrpc_error_code
} from '#lib/http/jsonrpc_errors.ts';
import type { JsonrpcErrorCode } from '#lib/http/jsonrpc.ts';

import {
	TestEnvironment,
	create_mock_transport,
	type CapturedSend
} from './action_environment_helpers.ts';

const ping_spec = {
	method: 'ping',
	kind: 'request_response',
	initiator: 'both',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	// a void input, the parameterless form — a `request_response` spec may not
	// take `literal(null)`, which absent params (read as `{}`) never satisfy
	input: fuz_void,
	output: object({ pong: literal(true) }),
	async: true,
	description: 'Health check'
} satisfies ActionSpecUnion;

const notify_spec = {
	method: 'thing_changed',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: object({ id: string }),
	output: fuz_void,
	async: true,
	description: 'Notification'
} satisfies ActionSpecUnion;

const void_request_spec = {
	method: 'refresh',
	kind: 'request_response',
	initiator: 'backend',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: fuz_void,
	output: object({ ok: literal(true) }),
	async: true,
	description: 'A parameterless backend-initiated request'
} satisfies ActionSpecUnion;

const void_notify_spec = {
	method: 'things_reset',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: fuz_void,
	output: fuz_void,
	async: true,
	description: 'A parameterless notification'
} satisfies ActionSpecUnion;

const optional_input_spec = {
	method: 'things_find',
	kind: 'request_response',
	initiator: 'backend',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: object({ limit: optional(number) }),
	output: object({ ok: literal(true) }),
	async: true,
	description: 'A request whose input fields are all optional'
} satisfies ActionSpecUnion;

describe('ActionDispatcher', () => {
	test('send returns error when no transport available', async () => {
		expect_logged_error('[peer] send failed: no transport available');
		const env = new TestEnvironment([ping_spec], 'backend');
		const peer = new ActionDispatcher({ environment: env });

		const result = await peer.send({ jsonrpc: '2.0', method: 'ping', id: 1 });
		assert.ok('error' in result);
		assert.ok((result as any).error.message.includes('no transport'));
	});

	test('send forwards request to transport', async () => {
		const env = new TestEnvironment([ping_spec], 'backend');
		const transports = new Transports();
		const responses = new Map([['ping', { pong: true }]]);
		transports.register_transport(create_mock_transport(responses));

		const peer = new ActionDispatcher({ environment: env, transports });

		const result = await peer.send({ jsonrpc: '2.0', method: 'ping', id: 1 });
		assert.ok('result' in result);
		assert.deepStrictEqual(result.result, { pong: true });
	});

	test('receive handles request and returns response', async () => {
		const env = new TestEnvironment([ping_spec], 'backend');
		// Handler on receive_request returns the output
		env.add_handler('ping', 'receive_request', () => ({ pong: true }));

		const peer = new ActionDispatcher({ environment: env });

		const result = await peer.receive({ jsonrpc: '2.0', method: 'ping', id: 42 });
		assert.deepEqual(result, { jsonrpc: '2.0', id: 42, result: { pong: true } });
	});

	test("receive answers a handler's invalid output without the output", async () => {
		expect_logged_error('[peer] receive request failed: ping');
		const env = new TestEnvironment([ping_spec], 'backend');
		env.add_handler('ping', 'receive_request', () => ({ pong: false, password_hash: 'sekrit' }));
		const peer = new ActionDispatcher({ environment: env });

		const result = await peer.receive({ jsonrpc: '2.0', method: 'ping', id: 42 });
		assert.ok(result && 'error' in result);
		assert.strictEqual((result as any).error.code, JSONRPC_ERROR_CODES.internal_error);
		assert.notInclude(JSON.stringify(result), 'sekrit');
	});

	test('receive returns method_not_found for unknown method', async () => {
		const env = new TestEnvironment([], 'backend'); // no specs
		const peer = new ActionDispatcher({ environment: env });

		const result = await peer.receive({ jsonrpc: '2.0', method: 'unknown', id: 1 });
		assert.ok(result);
		assert.ok('error' in result);
		assert.ok((result as any).error.message.includes('unknown'));
	});

	test('an unknown method is logged escaped', async () => {
		const env = new TestEnvironment([], 'backend');
		const warn = vi.fn();
		const log: ActionLog = { ...console_action_log, warn };
		const peer = new ActionDispatcher({ environment: Object.assign(env, { log }) });

		await peer.receive({ jsonrpc: '2.0', method: 'x\nforged', id: 1 });
		await peer.receive({ jsonrpc: '2.0', method: 'x\nforged' });
		assert.deepStrictEqual(
			warn.mock.calls.map((args) => args.join(' ')),
			[
				'[peer] receive request: method not found: x\\u000aforged',
				'[peer] receive notification: method not found: x\\u000aforged'
			]
		);
	});

	test('receive handles notification without response', async () => {
		const env = new TestEnvironment([notify_spec], 'backend');
		let received = false;
		env.add_handler('thing_changed', 'receive', () => {
			received = true;
		});

		const peer = new ActionDispatcher({ environment: env });
		const result = await peer.receive({
			jsonrpc: '2.0',
			method: 'thing_changed',
			params: { id: 'abc' }
		});

		assert.isNull(result);
		assert.ok(received);
	});

	test('receive drops keys a notification carries beyond its spec', async () => {
		const env = new TestEnvironment([notify_spec], 'backend');
		const inputs: Array<unknown> = [];
		env.add_handler('thing_changed', 'receive', (event) => {
			inputs.push(event.data.input);
		});
		const peer = new ActionDispatcher({ environment: env });

		const result = await peer.receive({
			jsonrpc: '2.0',
			method: 'thing_changed',
			params: { id: 'abc', added_by_a_newer_server: 1 }
		});

		assert.isNull(result);
		assert.deepStrictEqual(inputs, [{ id: 'abc' }]);
	});

	test('receive refuses a notification missing a required key', async () => {
		expect_logged_error('[peer] receive notification failed:');
		const env = new TestEnvironment([notify_spec], 'backend');
		let received = false;
		env.add_handler('thing_changed', 'receive', () => {
			received = true;
		});
		const peer = new ActionDispatcher({ environment: env });

		await peer.receive({ jsonrpc: '2.0', method: 'thing_changed', params: { extra: true } });

		assert.ok(!received);
	});

	test('receive still refuses unknown keys on a request', async () => {
		expect_logged_error('[peer] receive request failed: things_find');
		const env = new TestEnvironment([optional_input_spec], 'backend');
		let handled = false;
		env.add_handler('things_find', 'receive_request', () => {
			handled = true;
			return { ok: true };
		});
		const peer = new ActionDispatcher({ environment: env });

		const result = await peer.receive({
			jsonrpc: '2.0',
			method: 'things_find',
			id: 1,
			params: { limit: 1, extra: true }
		});

		assert.ok(result && 'error' in result);
		assert.ok(!handled);
	});

	test('receive reads absent, null, and {} params of a void request as the no-arg call', async () => {
		const env = new TestEnvironment([void_request_spec], 'backend');
		const inputs: Array<unknown> = [];
		env.add_handler('refresh', 'receive_request', (event) => {
			inputs.push(event.data.input);
			return { ok: true };
		});
		const peer = new ActionDispatcher({ environment: env });

		const shapes: Array<[string, Record<string, unknown>]> = [
			['absent', {}],
			['null', { params: null }],
			['{}', { params: {} }]
		];
		for (const [label, params] of shapes) {
			const result = await peer.receive({ jsonrpc: '2.0', method: 'refresh', id: 1, ...params });
			assert.ok(result && 'result' in result, `${label}: ${JSON.stringify(result)}`);
			assert.deepStrictEqual(result.result, { ok: true }, label);
		}
		assert.deepStrictEqual(inputs, [undefined, undefined, undefined]);
	});

	test('receive refuses non-empty params of a void request', async () => {
		expect_logged_error('[peer] receive request failed: refresh');
		const env = new TestEnvironment([void_request_spec], 'backend');
		let handled = false;
		env.add_handler('refresh', 'receive_request', () => {
			handled = true;
			return { ok: true };
		});
		const peer = new ActionDispatcher({ environment: env });

		for (const params of [{ extra: 1 }, []]) {
			const result = await peer.receive({ jsonrpc: '2.0', method: 'refresh', id: 1, params });
			assert.ok(result && 'error' in result, JSON.stringify(params));
		}
		assert.ok(!handled);
	});

	test('receive reads absent and null params of an all-optional input as {}', async () => {
		expect_logged_error('[peer] receive request failed: things_find');
		const env = new TestEnvironment([optional_input_spec], 'backend');
		const inputs: Array<unknown> = [];
		env.add_handler('things_find', 'receive_request', (event) => {
			inputs.push(event.data.input);
			return { ok: true };
		});
		const peer = new ActionDispatcher({ environment: env });

		for (const params of [{}, { params: null }, { params: { limit: 2 } }]) {
			const result = await peer.receive({
				jsonrpc: '2.0',
				method: 'things_find',
				id: 1,
				...params
			});
			assert.ok(result && 'result' in result, JSON.stringify(result));
		}
		assert.deepStrictEqual(inputs, [{}, {}, { limit: 2 }]);

		const strict = await peer.receive({
			jsonrpc: '2.0',
			method: 'things_find',
			id: 1,
			params: { extra: true }
		});
		assert.ok(strict && 'error' in strict, 'unknown keys are still refused');
	});

	test('receive reads {} params of a void notification as the no-arg call', async () => {
		const env = new TestEnvironment([void_notify_spec], 'backend');
		const inputs: Array<unknown> = [];
		env.add_handler('things_reset', 'receive', (event) => {
			inputs.push(event.data.input);
		});
		const peer = new ActionDispatcher({ environment: env });

		for (const params of [{}, { params: null }, { params: {} }]) {
			const result = await peer.receive({ jsonrpc: '2.0', method: 'things_reset', ...params });
			assert.isNull(result);
		}
		assert.deepStrictEqual(inputs, [undefined, undefined, undefined]);
	});

	test('receive returns invalid_request for non-jsonrpc message', async () => {
		const env = new TestEnvironment([], 'backend');
		const peer = new ActionDispatcher({ environment: env });

		const result = await peer.receive({ not: 'jsonrpc' });
		assert.ok(result);
		assert.ok('error' in result);
	});

	test('receive refuses a request whose id is not a string or number, undispatched', async () => {
		const env = new TestEnvironment([ping_spec], 'backend');
		let calls = 0;
		env.add_handler('ping', 'receive_request', () => {
			calls++;
			return { pong: true };
		});
		const peer = new ActionDispatcher({ environment: env });

		for (const id of [null, {}, true]) {
			assert.deepStrictEqual(await peer.receive({ jsonrpc: '2.0', id, method: 'ping' }), {
				jsonrpc: '2.0',
				id: null,
				error: jsonrpc_error_messages.invalid_request()
			});
		}
		assert.strictEqual(calls, 0);
	});

	test('receive answers a message that is no object with a null id', async () => {
		const peer = new ActionDispatcher({ environment: new TestEnvironment([], 'backend') });
		for (const message of [5, 'abc', '', null, undefined, true, [1]]) {
			assert.deepStrictEqual(await peer.receive(message), {
				jsonrpc: '2.0',
				id: null,
				error: jsonrpc_error_messages.invalid_request()
			});
		}
	});

	test('default_send_options.queue propagates to transport', async () => {
		const env = new TestEnvironment([ping_spec], 'backend');
		const transports = new Transports();
		const captured: Array<CapturedSend> = [];
		const responses = new Map([['ping', { pong: true }]]);
		transports.register_transport(create_mock_transport(responses, captured));

		const peer = new ActionDispatcher({
			environment: env,
			transports,
			default_send_options: { queue: true }
		});

		await peer.send({ jsonrpc: '2.0', method: 'ping', id: 1 });
		assert.strictEqual(captured.length, 1);
		assert.strictEqual(captured[0]!.options?.queue, true);
	});

	test('per-call queue overrides default_send_options.queue', async () => {
		const env = new TestEnvironment([ping_spec], 'backend');
		const transports = new Transports();
		const captured: Array<CapturedSend> = [];
		const responses = new Map([['ping', { pong: true }]]);
		transports.register_transport(create_mock_transport(responses, captured));

		const peer = new ActionDispatcher({
			environment: env,
			transports,
			default_send_options: { queue: true }
		});

		await peer.send({ jsonrpc: '2.0', method: 'ping', id: 2 }, { queue: false });
		assert.strictEqual(captured.length, 1);
		assert.strictEqual(captured[0]!.options?.queue, false);
	});
});

describe('ActionDispatcher diagnostics log', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('resolve_action_log falls back to console only when log is unset', () => {
		const env = new TestEnvironment([], 'backend');
		assert.strictEqual(resolve_action_log(env), console_action_log);
		assert.isNull(resolve_action_log(Object.assign(env, { log: null })));
	});

	test('an unset log reports a notification that fails to parse via console.error', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const peer = new ActionDispatcher({
			environment: new TestEnvironment([notify_spec], 'backend')
		});
		await peer.receive({ jsonrpc: '2.0', method: 'thing_changed', params: { id: 1, extra: true } });
		assert.strictEqual(error.mock.calls.length, 1);
		assert.include(String(error.mock.calls[0]![0]), 'receive notification failed');
	});

	test('an unset log reports a throwing notification handler via console.error', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const env = new TestEnvironment([notify_spec], 'backend');
		env.add_handler('thing_changed', 'receive', () => {
			throw new Error('boom');
		});
		const peer = new ActionDispatcher({ environment: env });
		await peer.receive({ jsonrpc: '2.0', method: 'thing_changed', params: { id: 'a' } });
		assert.strictEqual(error.mock.calls.length, 1);
		assert.deepInclude(error.mock.calls[0]![2], { message: 'boom' });
	});

	test('a throw in a send_response handler is logged, and the success still answered', async () => {
		const error = vi.fn();
		const env = Object.assign(new TestEnvironment([ping_spec], 'backend'), {
			log: { error, warn: vi.fn(), debug: vi.fn() }
		});
		env.add_handler('ping', 'receive_request', () => ({ pong: true }));
		env.add_handler('ping', 'send_response', () => {
			throw jsonrpc_errors.conflict('boom');
		});
		const peer = new ActionDispatcher({ environment: env });
		assert.deepStrictEqual(await peer.receive({ jsonrpc: '2.0', method: 'ping', id: 1 }), {
			jsonrpc: '2.0',
			id: 1,
			result: { pong: true }
		});
		assert.strictEqual(error.mock.calls.length, 1);
		assert.strictEqual(error.mock.calls[0]![1], 'ping');
		assert.deepInclude(error.mock.calls[0]![2], { message: 'boom' });
	});

	test('an unset log reports an unknown notification method via console.warn', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const peer = new ActionDispatcher({ environment: new TestEnvironment([], 'backend') });
		await peer.receive({ jsonrpc: '2.0', method: 'nope', params: {} });
		assert.strictEqual(warn.mock.calls.length, 1);
	});

	test('a refused request logs at debug, a failed one at error', async () => {
		const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
		const env = Object.assign(new TestEnvironment([ping_spec], 'backend'), { log });
		const transports = new Transports();
		let code: number = JSONRPC_ERROR_CODES.not_found;
		transports.register_transport({
			transport_name: 'mock',
			send: (async (message: any) => ({
				jsonrpc: '2.0',
				id: message.id,
				error: { code, message: 'no' }
			})) as Transport['send'],
			is_ready: () => true
		});
		const peer = new ActionDispatcher({ environment: env, transports });

		// a consumer code registered with a 4xx status is a refusal too
		const consumer_refusal = -32061 as JsonrpcErrorCode;
		register_jsonrpc_error_code(consumer_refusal, 422);
		// a refusal the server answered is the caller's to handle
		for (const refusal of [
			consumer_refusal,
			JSONRPC_ERROR_CODES.not_found,
			JSONRPC_ERROR_CODES.forbidden,
			JSONRPC_ERROR_CODES.unauthenticated,
			JSONRPC_ERROR_CODES.rate_limited
		]) {
			code = refusal;
			const result = await peer.send({ jsonrpc: '2.0', method: 'ping', id: 1 });
			assert.ok('error' in result);
		}
		assert.strictEqual(log.error.mock.calls.length, 0);
		const failed = log.debug.mock.calls.filter(
			([label]) => label === '[peer] send request failed:'
		);
		assert.strictEqual(failed.length, 5);
		assert.deepStrictEqual(failed[0], ['[peer] send request failed:', 'ping', 'no']);

		// a server or connection failure is a fault, and so is a protocol one
		// answering 4xx (twin drift, version skew)
		for (const failure of [
			JSONRPC_ERROR_CODES.internal_error,
			JSONRPC_ERROR_CODES.service_unavailable,
			JSONRPC_ERROR_CODES.timeout,
			JSONRPC_ERROR_CODES.method_not_found,
			JSONRPC_ERROR_CODES.invalid_params,
			JSONRPC_ERROR_CODES.parse_error,
			JSONRPC_ERROR_CODES.invalid_request
		]) {
			code = failure;
			await peer.send({ jsonrpc: '2.0', method: 'ping', id: 1 });
		}
		assert.strictEqual(log.error.mock.calls.length, 7);
		assert.deepStrictEqual(log.error.mock.calls[0], ['[peer] send request failed:', 'ping', 'no']);
	});

	test('log: null silences the diagnostics', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const env = Object.assign(new TestEnvironment([notify_spec], 'backend'), { log: null });
		const peer = new ActionDispatcher({ environment: env });
		await peer.receive({ jsonrpc: '2.0', method: 'thing_changed', params: { id: 1 } });
		assert.strictEqual(error.mock.calls.length, 0);
	});
});
