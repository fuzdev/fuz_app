/**
 * `compile_action_registry` refuses an `ActionSpec` whose `input` or `output`
 * holds a value that is not a schema at registration, naming the action and the
 * slot — on every spec, a handler-less or notification spec included — and
 * admits a `@fuzdev/fuz_schema` schema in each; refuses an empty method name;
 * refuses a null `input` on a dispatched request and on a notification; and
 * refuses an identity-optional auth (`account: 'optional', actor: 'optional'`)
 * with side effects, while admitting that auth read-only and the anonymous
 * write that resolves no actor.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { literal, object, string, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';

import { compile_action_registry } from '#lib/actions/compile_action_registry.ts';
import { ActingActor } from '#lib/primitive_schemas.ts';
import type { Action } from '#lib/actions/action_types.ts';

const base_spec = {
	method: 'take_thing',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: false,
	input: object({ name: string }),
	output: object({ ok: literal(true) }),
	async: true,
	description: 'Takes a thing.'
} as const;

// a spec is data: a JS caller, or one cast past the types, can put anything in a slot
const compile = (overrides: Record<string, unknown>, with_handler = true): void => {
	const action = {
		spec: { ...base_spec, ...overrides },
		...(with_handler ? { handler: async () => ({ ok: true }) } : {})
	} as unknown as Action;
	compile_action_registry([action], 'RPC action');
};

const NOT_SCHEMAS: Array<[string, unknown]> = [
	['an empty object', {}],
	['null', null],
	['undefined', undefined],
	['a string', 'string'],
	['a schema-shaped object', { kind: 'string', def: {} }]
];

const refusal = (slot: string): RegExp =>
	new RegExp(`^RPC action "take_thing": ${slot} is .*a @fuzdev/fuz_schema schema$`);

describe('compile_action_registry refuses a value that is not a schema', () => {
	for (const slot of ['input', 'output'] as const) {
		for (const [label, value] of NOT_SCHEMAS) {
			test(`${label} as ${slot}, naming the action and slot`, () => {
				assert.throws(() => compile({ [slot]: value }), refusal(slot));
			});
		}

		test(`on a handler-less spec's ${slot}`, () => {
			assert.throws(() => compile({ [slot]: {} }, false), refusal(slot));
		});
	}

	test('on a notification spec', () => {
		assert.throws(
			() =>
				compile(
					{ kind: 'remote_notification', initiator: 'backend', auth: null, input: {} },
					false
				),
			refusal('input')
		);
	});

	test('before the checks that read the schemas', () => {
		// the acting biconditional reads input; without the slot check first,
		// this threw a TypeError naming nothing
		assert.throws(() => compile({ input: {} }), refusal('input'));
	});
});

describe('compile_action_registry refuses an empty method name', () => {
	test('on a dispatched request', () => {
		assert.throws(() => compile({ method: '' }), /^RPC action has an empty method name$/);
	});

	test('on a handler-less spec', () => {
		assert.throws(() => compile({ method: '' }, false), /^RPC action has an empty method name$/);
	});
});

describe('compile_action_registry admits', () => {
	test('fuz_schema schemas', () => {
		compile({});
	});
});

describe('compile_action_registry and a null input', () => {
	const notification = { kind: 'remote_notification', initiator: 'backend', auth: null };

	test('refuses it on a dispatched request', () => {
		assert.throws(() => compile({ input: literal(null) }), /uses a null schema for input/);
	});

	test('refuses it on a notification, whose receiver reads absent params as {}', () => {
		assert.throws(
			() => compile({ ...notification, input: literal(null) }, false),
			/uses a null schema for input/
		);
	});

	test('admits a void input on a notification', () => {
		compile({ ...notification, input: fuz_void, output: fuz_void }, false);
	});
});

describe('compile_action_registry and identity-optional auth', () => {
	const identity_optional = {
		auth: { account: 'optional', actor: 'optional' },
		input: object({ name: string, acting: ActingActor })
	};

	test('refuses it with side effects', () => {
		assert.throws(
			() => compile({ ...identity_optional, side_effects: true }),
			/^RPC action "take_thing" pairs an identity-optional auth .* must be read-only, or an anonymous caller would reach the write/
		);
	});

	test('refuses it with side effects on a handler-less spec', () => {
		assert.throws(
			() => compile({ ...identity_optional, side_effects: true }, false),
			/must be read-only/
		);
	});

	test('admits it read-only', () => {
		compile({ ...identity_optional, side_effects: false });
	});

	test('admits the anonymous write that resolves no actor', () => {
		compile({ auth: { account: 'optional', actor: 'none' }, side_effects: true });
	});

	test('admits a write that requires the account', () => {
		compile({
			...identity_optional,
			auth: { account: 'required', actor: 'optional' },
			side_effects: true
		});
	});
});
