/**
 * Tests for broadcast_api.ts — generic backend broadcast plumbing.
 *
 * Covers the three surface contracts:
 * - input validation (silent skip + log on bad input)
 * - unfiltered broadcast (`registry.broadcast`)
 * - ACL path (per-connection predicate via ConnectionRegistry)
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import {
	object,
	optional,
	pipe,
	string,
	transform,
	void as fuz_void
} from '@fuzdev/fuz_schema/schema.ts';

import {
	create_broadcast_api,
	type BroadcastTarget,
	type ShouldDeliverFn
} from '#lib/actions/broadcast_api.ts';
import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import type { JsonrpcNotification } from '#lib/http/jsonrpc.ts';
import type { ActionSpecUnion } from '#lib/actions/action_spec.ts';
import { create_fake_ws } from '#lib/testing/ws_round_trip.ts';
import { create_uuid } from '#lib/primitive_schemas.ts';
import { create_test_identity } from './connection_identity_helpers.ts';

const thing_changed_spec = {
	method: 'thing_changed',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: object({ id: string, owner_account_id: optional(string) }),
	output: fuz_void,
	async: true,
	description: 'Broadcast notification for tests'
} satisfies ActionSpecUnion;

interface TestApi {
	thing_changed: (input: { id: string; owner_account_id?: string }) => Promise<void>;
}

describe('create_broadcast_api', () => {
	test('exposes a method per spec', () => {
		const registry = new ConnectionRegistry();
		const api = create_broadcast_api<TestApi>({
			registry,
			specs: [thing_changed_spec],
			log: null
		});
		assert.typeOf(api.thing_changed, 'function');
	});

	test('unfiltered broadcast sends to every connection', async () => {
		const registry = new ConnectionRegistry();
		const account_a = create_uuid();
		const account_b = create_uuid();
		const a = create_fake_ws();
		const b = create_fake_ws();
		registry.add_connection(
			a.ws,
			create_test_identity({ session_hash: 'hash_a', account_id: account_a })
		);
		registry.add_connection(
			b.ws,
			create_test_identity({ session_hash: 'hash_b', account_id: account_b })
		);

		const api = create_broadcast_api<TestApi>({
			registry,
			specs: [thing_changed_spec],
			log: null
		});
		await api.thing_changed({ id: 'x' });

		assert.strictEqual(a.sends.length, 1);
		assert.strictEqual(b.sends.length, 1);
		const parsed = JSON.parse(a.sends[0]!);
		assert.strictEqual(parsed.method, 'thing_changed');
		assert.deepStrictEqual(parsed.params, { id: 'x' });
		assert.strictEqual(parsed.id, undefined); // notification has no id
	});

	test('validates input and skips send on failure', async () => {
		const registry = new ConnectionRegistry();
		const { ws } = create_fake_ws();
		registry.add_connection(
			ws,
			create_test_identity({ session_hash: 'hash_a', account_id: create_uuid() })
		);

		const log_errors: Array<Array<unknown>> = [];
		const api = create_broadcast_api<TestApi>({
			registry,
			specs: [thing_changed_spec],
			log: {
				error: (...args: Array<unknown>) => log_errors.push(args),
				info: () => {},
				warn: () => {},
				debug: () => {},
				trace: () => {}
			} as never
		});

		// `id` must be a string; pass a number to fail validation
		await api.thing_changed({ id: 42 as unknown as string });

		assert.strictEqual(log_errors.length, 1);
		const first = log_errors[0]!;
		assert.include(String(first[0]), 'input validation failed');
	});

	test('logs a throw out of the input schema instead of throwing it', async () => {
		const registry = new ConnectionRegistry();
		const { ws, sends } = create_fake_ws();
		registry.add_connection(
			ws,
			create_test_identity({ session_hash: 'hash_a', account_id: create_uuid() })
		);
		const log_errors: Array<Array<unknown>> = [];
		const throwing_spec: ActionSpecUnion = {
			...thing_changed_spec,
			input: pipe(
				thing_changed_spec.input,
				transform((): string => {
					throw new Error('transform failed');
				})
			)
		};
		const api = create_broadcast_api<TestApi>({
			registry,
			specs: [throwing_spec],
			log: {
				error: (...args: Array<unknown>) => log_errors.push(args),
				info: () => {},
				warn: () => {},
				debug: () => {},
				trace: () => {}
			} as never
		});

		await api.thing_changed({ id: 'x' });

		assert.strictEqual(sends.length, 0);
		assert.strictEqual(log_errors.length, 1);
		assert.include(String(log_errors[0]![1]), 'transform failed');
	});

	test('validates the input, sending the parsed value', async () => {
		const registry = new ConnectionRegistry();
		const { ws, sends } = create_fake_ws();
		registry.add_connection(
			ws,
			create_test_identity({ session_hash: 'hash_a', account_id: create_uuid() })
		);
		const log_errors: Array<Array<unknown>> = [];
		const api = create_broadcast_api<TestApi>({
			registry,
			specs: [thing_changed_spec],
			log: {
				error: (...args: Array<unknown>) => log_errors.push(args),
				info: () => {},
				warn: () => {},
				debug: () => {},
				trace: () => {}
			} as never
		});

		await api.thing_changed({ id: 'x' });
		assert.strictEqual(sends.length, 1);
		assert.deepStrictEqual(JSON.parse(sends[0]!).params, { id: 'x' });

		await api.thing_changed({ id: 42 as unknown as string });
		assert.strictEqual(sends.length, 1, 'an invalid input is not sent');
		assert.strictEqual(log_errors.length, 1);
		assert.include(String(log_errors[0]![0]), 'input validation failed');
	});

	test('a broadcast with no connections reaches nobody and does not throw', async () => {
		const registry = new ConnectionRegistry(); // no connections
		const api = create_broadcast_api<TestApi>({
			registry,
			specs: [thing_changed_spec],
			log: null
		});
		// Should not throw
		await api.thing_changed({ id: 'x' });
		assert.strictEqual(registry.connection_count() > 0, false);
	});

	test('should_deliver filters per connection by identity', async () => {
		const registry = new ConnectionRegistry();
		const account_a = create_uuid();
		const account_b = create_uuid();
		const a = create_fake_ws();
		const b = create_fake_ws();
		registry.add_connection(
			a.ws,
			create_test_identity({ session_hash: 'hash_a', account_id: account_a })
		);
		registry.add_connection(
			b.ws,
			create_test_identity({ session_hash: 'hash_b', account_id: account_b })
		);

		const should_deliver: ShouldDeliverFn = (identity, _method, input) => {
			const payload = input as { owner_account_id?: string };
			return identity.account_id === payload.owner_account_id;
		};

		const api = create_broadcast_api<TestApi>({
			registry,
			specs: [thing_changed_spec],
			log: null,
			should_deliver
		});
		await api.thing_changed({ id: 'x', owner_account_id: account_a });

		assert.strictEqual(a.sends.length, 1);
		assert.strictEqual(b.sends.length, 0);
	});

	test('takes any broadcast target, filtered or not', async () => {
		const unfiltered: Array<JsonrpcNotification> = [];
		const filtered: Array<JsonrpcNotification> = [];
		const target: BroadcastTarget = {
			broadcast: (message) => {
				unfiltered.push(message);
				return 0;
			},
			broadcast_filtered: (message) => {
				filtered.push(message as JsonrpcNotification);
				return 0;
			}
		};
		await create_broadcast_api<TestApi>({
			registry: target,
			specs: [thing_changed_spec],
			log: null
		}).thing_changed({ id: 'x' });
		await create_broadcast_api<TestApi>({
			registry: target,
			specs: [thing_changed_spec],
			log: null,
			should_deliver: () => true
		}).thing_changed({ id: 'y' });

		assert.deepStrictEqual(
			unfiltered.map((m) => m.params),
			[{ id: 'x' }]
		);
		assert.deepStrictEqual(
			filtered.map((m) => m.params),
			[{ id: 'y' }]
		);
	});

	test('registers a method for each spec', () => {
		const other_spec: ActionSpecUnion = {
			...thing_changed_spec,
			method: 'other_thing_changed'
		};
		const registry = new ConnectionRegistry();
		const api = create_broadcast_api<Record<string, (input: unknown) => Promise<void>>>({
			registry,
			specs: [thing_changed_spec, other_spec],
			log: null
		});
		assert.typeOf(api.thing_changed, 'function');
		assert.typeOf(api.other_thing_changed, 'function');
	});

	test('should_deliver sees validated payload, not raw input', async () => {
		const registry = new ConnectionRegistry();
		const { ws } = create_fake_ws();
		registry.add_connection(
			ws,
			create_test_identity({ session_hash: 'hash_a', account_id: create_uuid() })
		);

		let seen_input: unknown = null;
		let seen_method: string | null = null;
		const should_deliver: ShouldDeliverFn = (_id, method, input) => {
			seen_method = method;
			seen_input = input;
			return true;
		};
		const api = create_broadcast_api<TestApi>({
			registry,
			specs: [thing_changed_spec],
			log: null,
			should_deliver
		});
		await api.thing_changed({ id: 'x' });

		assert.strictEqual(seen_method, 'thing_changed');
		assert.deepStrictEqual(seen_input, { id: 'x' });
	});
});
