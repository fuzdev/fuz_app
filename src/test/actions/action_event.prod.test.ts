/**
 * Production-mode coverage for handler-error messages in `ActionEvent`.
 *
 * A handler that throws while answering a remote caller (`receive_request`)
 * must not put the raw exception message on the wire in production — it can
 * carry paths or secrets. Local phases keep the message in every mode, since
 * it never leaves the process. Vitest runs with `DEV=true`, so this imports
 * the module fresh under a scoped `esm-env` mock. Sibling of the DEV-mode
 * assertions in `action_event.test.ts` and `action_dispatcher.test.ts`. An output that
 * doesn't match `spec.output` is held to the same rule.
 *
 * @module
 */

import { test, assert, afterEach, vi } from 'vitest';
import { object, string } from '@fuzdev/fuz_schema/schema.ts';

import type { ActionEventEnvironment } from '#lib/actions/action_event_types.ts';
import type { ActionSpecUnion } from '#lib/actions/action_spec.ts';

afterEach(() => {
	vi.doUnmock('esm-env');
	vi.resetModules();
});

const echo_spec = {
	method: 'echo',
	kind: 'request_response',
	initiator: 'both',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: object({ text: string }),
	output: object({ text: string }),
	async: true,
	description: 'Echo'
} satisfies ActionSpecUnion;

const create_env = (phase: string): ActionEventEnvironment => ({
	executor: 'frontend',
	log: null,
	lookup_action_spec: (method) => (method === echo_spec.method ? echo_spec : undefined),
	lookup_action_handler: (method, p) =>
		method === echo_spec.method && p === phase
			? () => {
					throw new Error('secret path /home/x');
				}
			: undefined
});

/** An environment over `handlers` by phase, and each error it logs as one string. */
const create_logged_env = (
	handlers: Record<string, () => unknown>
): { env: ActionEventEnvironment; logged: Array<string> } => {
	const logged: Array<string> = [];
	const env: ActionEventEnvironment = {
		...create_env('none'),
		lookup_action_handler: (_method, phase) => handlers[phase],
		log: {
			error: (...args) => logged.push(args.map(String).join(' ')),
			warn: () => {},
			debug: () => {}
		}
	};
	return { env, logged };
};

const import_fresh = async (): Promise<typeof import('#lib/actions/action_event.ts')> => {
	vi.resetModules();
	vi.doMock('esm-env', () => ({ DEV: false, BROWSER: false }));
	return import('#lib/actions/action_event.ts');
};

test('a throw answering a remote request is redacted in production', async () => {
	const { create_action_event } = await import_fresh();
	const event = create_action_event(
		create_env('receive_request'),
		echo_spec,
		{ text: 'hi' },
		'receive_request'
	);
	event.set_request({ jsonrpc: '2.0', id: 1, method: 'echo', params: { text: 'hi' } });
	await event.parse().handle_async();
	assert.strictEqual(event.data.phase, 'send_error');
	assert.ok(event.data.error);
	assert.notInclude(event.data.error.message, 'secret');
	assert.strictEqual(event.data.error.message, 'internal server error');
});

test('an invalid output answering a remote request says nothing of it in production', async () => {
	const { create_action_event } = await import_fresh();
	const { env, logged } = create_logged_env({
		receive_request: () => ({ text: 'hi', password_hash: 'secret' })
	});
	const event = create_action_event(env, echo_spec, { text: 'hi' }, 'receive_request');
	event.set_request({ jsonrpc: '2.0', id: 1, method: 'echo', params: { text: 'hi' } });
	await event.parse().handle_async();
	assert.strictEqual(event.data.step, 'failed');
	assert.ok(event.data.error);
	assert.strictEqual(event.data.error.message, 'internal server error');
	assert.strictEqual(event.data.error.data, undefined);
	assert.strictEqual(logged.length, 1);
	assert.include(logged[0], 'password_hash');
	assert.notInclude(logged[0], 'secret');
});

test('an invalid output of a local call keeps its detail in production', async () => {
	const { create_action_event } = await import_fresh();
	const spec = {
		...echo_spec,
		kind: 'local_call',
		auth: null
	} satisfies ActionSpecUnion;
	const { env, logged } = create_logged_env({ execute: () => ({ text: 1 }) });
	const event = create_action_event(env, spec, { text: 'hi' });
	await event.parse().handle_async();
	assert.strictEqual(event.data.step, 'failed');
	assert.match(String(event.data.error?.message), /failed to parse output: text/);
	assert.property(event.data.error?.data, 'validation_errors');
	assert.deepStrictEqual(logged, []);
});

test('a throw in send_error answering a remote request is redacted and logged', async () => {
	const { create_action_event } = await import_fresh();
	const throws = (message: string) => (): never => {
		throw new Error(message);
	};
	const { env, logged } = create_logged_env({
		receive_request: throws('secret a'),
		send_error: throws('secret b')
	});
	const event = create_action_event(env, echo_spec, { text: 'hi' }, 'receive_request');
	event.set_request({ jsonrpc: '2.0', id: 1, method: 'echo', params: { text: 'hi' } });
	await event.parse().handle_async();
	await event.handle_async();
	assert.strictEqual(event.data.step, 'failed');
	assert.strictEqual(event.data.error?.message, 'internal server error');
	assert.strictEqual(logged.length, 2);
	assert.include(logged[0], 'secret a');
	assert.include(logged[1], 'secret b');
});

test('a throw in send_error of a request that failed to send keeps its message', async () => {
	const { create_action_event } = await import_fresh();
	const { env, logged } = create_logged_env({
		send_request: () => {
			throw new Error('a');
		},
		send_error: () => {
			throw new Error('b');
		}
	});
	const event = create_action_event(env, echo_spec, { text: 'hi' });
	await event.parse().handle_async();
	await event.handle_async();
	assert.strictEqual(event.data.error?.message, 'b');
	assert.deepStrictEqual(logged, []);
});

test('a throw in a local phase keeps its message in production', async () => {
	const { create_action_event } = await import_fresh();
	const event = create_action_event(create_env('send_request'), echo_spec, { text: 'hi' });
	await event.parse().handle_async();
	assert.strictEqual(event.data.phase, 'send_error');
	assert.strictEqual(event.data.error?.message, 'secret path /home/x');
});
