/**
 * Tests for action_registry.ts — ActionRegistry lookup and kind filtering.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { literal, void as fuz_void } from '@fuzdev/fuz_schema/schema.ts';

import { ActionRegistry } from '#lib/actions/action_registry.ts';

// Minimal spec factories — plain objects that satisfy ActionSpecUnion discriminants

const rr = (
	method: string,
	initiator: 'frontend' | 'backend' | 'both' = 'frontend',
	streams?: string
) =>
	({
		method,
		kind: 'request_response' as const,
		initiator,
		auth: { account: 'required', actor: 'none' } as const,
		side_effects: true as const,
		input: literal(null),
		output: literal(null),
		async: true as const,
		description: method,
		...(streams ? { streams } : {})
	}) as const;

const rn = (method: string, initiator: 'frontend' | 'backend' | 'both' = 'backend') =>
	({
		method,
		kind: 'remote_notification' as const,
		initiator,
		auth: null,
		side_effects: true as const,
		input: literal(null),
		output: fuz_void,
		async: true as const,
		description: method
	}) as const;

const lc = (method: string) =>
	({
		method,
		kind: 'local_call' as const,
		initiator: 'frontend' as const,
		auth: null,
		side_effects: false,
		input: literal(null),
		output: literal(null),
		async: false as const,
		description: method
	}) as const;

describe('ActionRegistry', () => {
	test('empty registry has empty arrays and map', () => {
		const registry = new ActionRegistry([]);
		assert.deepEqual(registry.methods, []);
		assert.deepEqual(registry.specs, []);
		assert.strictEqual(registry.spec_by_method.size, 0);
	});

	test('single spec registry', () => {
		const registry = new ActionRegistry([rr('ping')]);
		assert.strictEqual(registry.specs.length, 1);
		assert.deepEqual(registry.methods, ['ping']);
	});

	describe('kind filtering', () => {
		const registry = new ActionRegistry([rr('a'), rr('b'), rn('c'), lc('d')]);

		test('remote_notification_specs filters to remote_notification', () => {
			assert.deepEqual(
				registry.remote_notification_specs.map((s) => s.method),
				['c']
			);
			assert.deepEqual(registry.remote_notification_methods, ['c']);
		});

		test('local_call_specs filters to local_call', () => {
			assert.deepEqual(
				registry.local_call_specs.map((s) => s.method),
				['d']
			);
			assert.deepEqual(registry.local_call_methods, ['d']);
		});

		test('methods holds every kind, in order', () => {
			assert.deepEqual(registry.methods, ['a', 'b', 'c', 'd']);
		});

		test('a kind with no spec answers empty', () => {
			const all_rr = new ActionRegistry([rr('x'), rr('y'), rr('z')]);
			assert.deepEqual(all_rr.remote_notification_specs, []);
			assert.deepEqual(all_rr.local_call_specs, []);
		});
	});

	test('broadcast_specs is what the backend can initiate, less the streams targets', () => {
		// A request_response parent declares `streams: '<notification_method>'` for
		// the notification its handler sends with `ctx.notify`, which is not callable
		// through `create_broadcast_api`.
		const registry = new ActionRegistry([
			rr('completion_create', 'frontend', 'completion_progress'),
			rn('completion_progress', 'backend'), // streams target — excluded
			rn('filer_change', 'backend'),
			rn('cursor_moved', 'both'),
			rn('user_typing', 'frontend'), // initiator = frontend — excluded
			rr('be_request', 'backend'), // not a notification — excluded
			lc('local')
		]);
		assert.deepEqual(
			registry.broadcast_specs.map((s) => s.method),
			['filer_change', 'cursor_moved']
		);
	});

	describe('returned arrays are independent copies', () => {
		test('mutating methods does not affect registry', () => {
			const registry = new ActionRegistry([rr('a'), rn('b'), lc('c')]);
			registry.methods.push('injected');
			assert.deepEqual(registry.methods, ['a', 'b', 'c']);
		});

		test('mutating specs does not affect registry', () => {
			const registry = new ActionRegistry([rr('a'), rn('b')]);
			registry.remote_notification_specs.pop();
			assert.strictEqual(registry.remote_notification_specs.length, 1);
		});
	});

	describe('spec_by_method', () => {
		const spec_a = rr('thing_create');
		const spec_b = rn('thing_created');
		const registry = new ActionRegistry([spec_a, spec_b]);

		test('returns a map keyed by method name', () => {
			const map = registry.spec_by_method;
			assert.strictEqual(map.size, 2);
			assert.strictEqual(map.get('thing_create')?.method, 'thing_create');
			assert.strictEqual(map.get('thing_created')?.method, 'thing_created');
		});

		test('returns undefined for unknown method', () => {
			assert.strictEqual(registry.spec_by_method.get('unknown'), undefined);
		});
	});
});
