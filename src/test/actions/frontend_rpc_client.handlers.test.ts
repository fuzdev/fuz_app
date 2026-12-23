/**
 * Tests for the handler maps `create_frontend_rpc_client` reads —
 * `action_handlers`, `lookup_frontend_action_handler`, and
 * `merge_frontend_action_handlers`.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { literal } from '@fuzdev/fuz_schema/schema.ts';

import {
	create_frontend_rpc_client,
	lookup_frontend_action_handler,
	merge_frontend_action_handlers
} from '#lib/actions/frontend_rpc_client.ts';
import type { ActionSpecUnion } from '#lib/actions/action_spec.ts';

const ping_spec = {
	method: 'ping',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: literal(null),
	output: literal(null),
	async: true,
	description: 'ping'
} satisfies ActionSpecUnion;

/** A generated-shaped handler map: an interface, which has no index signature. */
interface PingHandlers {
	ping?: { send_request?: (event: { tag: string }) => void };
	pushed?: { receive?: (event: { tag: string }) => void };
}

describe('action_handlers', () => {
	test('the environment reads the map at each dispatch, so a handler added later is found', () => {
		const handlers: PingHandlers = {};
		const { environment } = create_frontend_rpc_client({
			specs: [ping_spec],
			action_handlers: handlers
		});
		assert.strictEqual(environment.lookup_action_handler('ping', 'send_request'), undefined);
		const send_request = () => {};
		handlers.ping = { send_request };
		assert.strictEqual(environment.lookup_action_handler('ping', 'send_request'), send_request);
		assert.strictEqual(environment.lookup_action_handler('ping', 'receive'), undefined);
		assert.strictEqual(environment.lookup_action_handler('missing', 'receive'), undefined);
	});

	test('action_handlers and lookup_action_handler together throw', () => {
		assert.throws(
			() =>
				create_frontend_rpc_client({
					specs: [ping_spec],
					action_handlers: {},
					lookup_action_handler: () => undefined
				}),
			/pass one/
		);
	});

	test('lookup_frontend_action_handler reads by method then phase', () => {
		const receive = () => {};
		const handlers: PingHandlers = { pushed: { receive } };
		assert.strictEqual(lookup_frontend_action_handler(handlers, 'pushed', 'receive'), receive);
		assert.strictEqual(lookup_frontend_action_handler(handlers, 'pushed', 'execute'), undefined);
		assert.strictEqual(lookup_frontend_action_handler(handlers, 'ping', 'receive'), undefined);
	});
});

describe('merge_frontend_action_handlers', () => {
	test('a lone handler is kept as is, and the maps keep their type', () => {
		const receive = () => {};
		const send_request = () => {};
		const merged: PingHandlers = merge_frontend_action_handlers<PingHandlers>(
			{ pushed: { receive } },
			{ ping: { send_request } }
		);
		assert.strictEqual(merged.pushed?.receive, receive);
		assert.strictEqual(merged.ping?.send_request, send_request);
	});

	test('handlers of one method and phase each run, in order, and the first failure surfaces', async () => {
		const ran: Array<string> = [];
		const first_error = new Error('first');
		const merged = merge_frontend_action_handlers<PingHandlers>(
			{
				pushed: {
					receive: (event) => {
						ran.push(`a:${event.tag}`);
						throw first_error;
					}
				}
			},
			{
				pushed: {
					receive: (event) => {
						ran.push(`b:${event.tag}`);
						throw new Error('second');
					}
				}
			},
			{ pushed: { receive: (event) => void ran.push(`c:${event.tag}`) } }
		);
		const receive = lookup_frontend_action_handler(merged, 'pushed', 'receive')!;
		let caught: unknown;
		try {
			await receive({ tag: 'x' });
		} catch (error) {
			caught = error;
		}
		assert.strictEqual(caught, first_error);
		assert.deepEqual(ran, ['a:x', 'b:x', 'c:x']);
	});

	test('two handlers at a phase whose result the dispatcher reads throw, naming it', () => {
		interface ExecuteHandlers {
			compute?: { execute?: (event: unknown) => number; receive?: (event: unknown) => void };
		}
		for (const phase of ['execute', 'receive_request', 'receive_response'] as const) {
			assert.throws(
				() =>
					merge_frontend_action_handlers<Record<string, Record<string, () => number>>>(
						{ compute: { [phase]: () => 1 } },
						{ compute: { [phase]: () => 2 } }
					),
				new RegExp(`2 handlers for compute '${phase}'.*can't be combined`)
			);
		}
		// one handler there is kept as is, its result intact
		const execute = () => 1;
		const merged = merge_frontend_action_handlers<ExecuteHandlers>(
			{ compute: { execute } },
			{ compute: { receive: () => {} } }
		);
		assert.strictEqual(merged.compute?.execute, execute);
	});

	test('a method named like an object prototype member keeps its handlers', async () => {
		for (const method of ['constructor', 'toString', '__proto__']) {
			const ran: Array<string> = [];
			const to_map = (name: string): Record<string, { receive: () => void }> =>
				Object.fromEntries([[method, { receive: () => void ran.push(name) }]]);
			const merged = merge_frontend_action_handlers(to_map('a'), to_map('b'));
			assert.deepEqual(Object.keys(merged), [method]);
			await lookup_frontend_action_handler(merged, method, 'receive')!({});
			assert.deepEqual(ran, ['a', 'b']);
		}
	});

	test('no maps merge to an empty one', () => {
		assert.deepEqual(merge_frontend_action_handlers<PingHandlers>(), {});
	});

	test('a value that is no handler map is refused at compile time', () => {
		// @ts-expect-error a method's value must be a map of phases to handlers
		const not_a_map = merge_frontend_action_handlers({ ping: 1 });
		// @ts-expect-error a phase's value must be a handler
		const not_a_handler = merge_frontend_action_handlers({ ping: { receive: 'x' } });
		assert.ok(not_a_map && not_a_handler);
	});
});
