/**
 * Tests for `realtime/sse_registry.ts`.
 *
 * @module
 */

import { describe, assert, test, vi } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { SseRegistry } from '#lib/realtime/sse_registry.ts';
import type { SseStream } from '#lib/realtime/sse.ts';

import { create_mock_stream } from './sse_test_helpers.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

describe('SseRegistry', () => {
	test('starts with zero subscribers', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		assert.strictEqual(registry.count, 0);
	});

	test('subscribe increments count', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		registry.subscribe(stream);
		assert.strictEqual(registry.count, 1);
	});

	test('unsubscribe decrements count', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		const unsubscribe = registry.subscribe(stream);
		assert.strictEqual(registry.count, 1);
		unsubscribe();
		assert.strictEqual(registry.count, 0);
	});

	test('broadcast sends to all subscribers when no channel filter', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream1 = create_mock_stream<string>();
		const stream2 = create_mock_stream<string>();
		registry.subscribe(stream1);
		registry.subscribe(stream2);

		registry.broadcast('events', 'hello');

		assert.deepStrictEqual(stream1.sent, ['hello']);
		assert.deepStrictEqual(stream2.sent, ['hello']);
	});

	test('broadcast respects channel filters', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const runs_stream = create_mock_stream<string>();
		const hosts_stream = create_mock_stream<string>();
		const all_stream = create_mock_stream<string>();

		registry.subscribe(runs_stream, { channels: ['runs'] });
		registry.subscribe(hosts_stream, { channels: ['hosts'] });
		registry.subscribe(all_stream); // no filter = all channels

		registry.broadcast('runs', 'run_created');

		assert.deepStrictEqual(runs_stream.sent, ['run_created']);
		assert.deepStrictEqual(hosts_stream.sent, []);
		assert.deepStrictEqual(all_stream.sent, ['run_created']);
	});

	test('subscriber with multiple channels receives matching broadcasts', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		registry.subscribe(stream, { channels: ['runs', 'hosts'] });

		registry.broadcast('runs', 'run_event');
		registry.broadcast('hosts', 'host_event');
		registry.broadcast('other', 'other_event');

		assert.deepStrictEqual(stream.sent, ['run_event', 'host_event']);
	});

	test('empty channels array means all channels', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		registry.subscribe(stream, { channels: [] });

		registry.broadcast('any_channel', 'data');

		assert.deepStrictEqual(stream.sent, ['data']);
	});

	test('unsubscribed stream does not receive broadcasts', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		const unsubscribe = registry.subscribe(stream);

		registry.broadcast('ch', 'before');
		unsubscribe();
		registry.broadcast('ch', 'after');

		assert.deepStrictEqual(stream.sent, ['before']);
	});

	test('multiple subscribers can subscribe and unsubscribe independently', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream1 = create_mock_stream<string>();
		const stream2 = create_mock_stream<string>();
		const unsub1 = registry.subscribe(stream1);
		registry.subscribe(stream2);

		assert.strictEqual(registry.count, 2);

		unsub1();
		assert.strictEqual(registry.count, 1);

		registry.broadcast('ch', 'data');
		assert.deepStrictEqual(stream1.sent, []);
		assert.deepStrictEqual(stream2.sent, ['data']);
	});

	test('broadcast with no subscribers is a no-op', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		// should not throw
		registry.broadcast('ch', 'data');
		assert.strictEqual(registry.count, 0);
	});

	test('subscribe with scope only', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		registry.subscribe(stream, { channels: ['ch'], scope: 'session_x' });
		assert.strictEqual(registry.count, 1);
	});

	test('close_by_identity matches scope', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream1 = create_mock_stream<string>();
		const stream2 = create_mock_stream<string>();
		const stream3 = create_mock_stream<string>();

		registry.subscribe(stream1, { channels: ['ch'], scope: 'session_a' });
		registry.subscribe(stream2, { channels: ['ch'], scope: 'session_b' });
		registry.subscribe(stream3, { channels: ['ch'], scope: 'session_a' });

		assert.strictEqual(registry.count, 3);

		const closed = registry.close_by_identity('session_a');

		assert.strictEqual(closed, 2);
		assert.strictEqual(registry.count, 1);
		assert.ok(stream1.closed);
		assert.ok(!stream2.closed);
		assert.ok(stream3.closed);
	});

	test('close_by_identity matches groups', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream1 = create_mock_stream<string>();
		const stream2 = create_mock_stream<string>();

		registry.subscribe(stream1, { channels: ['ch'], groups: ['account_a'] });
		registry.subscribe(stream2, { channels: ['ch'], groups: ['account_b'] });

		const closed = registry.close_by_identity('account_a');
		assert.strictEqual(closed, 1);
		assert.ok(stream1.closed);
		assert.ok(!stream2.closed);
	});

	test('close_by_identity matches both scope and groups on the same subscriber', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		registry.subscribe(stream, { channels: ['ch'], scope: 'session_x', groups: ['account_a'] });

		// matched by scope
		const by_scope = registry.close_by_identity('session_x');
		assert.strictEqual(by_scope, 1);
		assert.ok(stream.closed);
	});

	test('close_by_identity returns 0 when no subscribers match', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		registry.subscribe(stream, { channels: ['ch'], scope: 'session_a' });

		const closed = registry.close_by_identity('nonexistent');

		assert.strictEqual(closed, 0);
		assert.strictEqual(registry.count, 1);
		assert.ok(!stream.closed);
	});

	test('close_by_identity does not close subscribers without any identity', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream_with_scope = create_mock_stream<string>();
		const stream_without_id = create_mock_stream<string>();

		registry.subscribe(stream_with_scope, { channels: ['ch'], scope: 'session_a' });
		registry.subscribe(stream_without_id, { channels: ['ch'] });

		const closed = registry.close_by_identity('session_a');

		assert.strictEqual(closed, 1);
		assert.strictEqual(registry.count, 1);
		assert.ok(stream_with_scope.closed);
		assert.ok(!stream_without_id.closed);
	});

	test('a stream whose close throws does not spare the streams after it', () => {
		// One broken stream ahead of the others would otherwise abort the loop
		// and leave the rest open on a revoked credential.
		const registry: SseRegistry<string> = new SseRegistry();
		const boom = new Error('controller already closed');
		const before = create_mock_stream<string>();
		const failing: SseStream<string> = {
			send() {},
			close() {
				throw boom;
			},
			on_close() {}
		};
		const after = create_mock_stream<string>();
		const bystander = create_mock_stream<string>();
		registry.subscribe(before, { scope: 'session_a' });
		registry.subscribe(failing, { scope: 'session_a' });
		registry.subscribe(after, { scope: 'session_a' });
		const pending = registry.subscribe_pending({ scope: 'session_a', required_roles: [] });
		registry.subscribe(bystander, { scope: 'session_b' });

		assert.throws(() => registry.close_by_identity('session_a'), boom);

		assert.ok(before.closed);
		assert.ok(after.closed, 'the stream after the throw was closed');
		assert.ok(!bystander.closed);
		// every match is unregistered, the failing one included
		assert.strictEqual(registry.count, 1, 'only the bystander remains');
		assert.strictEqual(registry.pending_count, 0);
		assert.strictEqual(registry.admit(pending, create_mock_stream<string>()), false);
		assert.strictEqual(registry.close_by_identity('session_a'), 0);
	});

	test('closed subscriber no longer receives broadcasts', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		registry.subscribe(stream, { channels: ['ch'], scope: 'session_a' });

		registry.broadcast('ch', 'before');
		registry.close_by_identity('session_a');
		registry.broadcast('ch', 'after');

		assert.deepStrictEqual(stream.sent, ['before']);
	});

	test('close_by_identity with empty registry is a no-op', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const closed = registry.close_by_identity('anything');
		assert.strictEqual(closed, 0);
	});

	test('scope + groups together: close by either key closes the subscriber', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		registry.subscribe(stream, { channels: ['ch'], scope: 'session_x', groups: ['account_a'] });

		// closing by group key
		const closed = registry.close_by_identity('account_a');
		assert.strictEqual(closed, 1);
		assert.ok(stream.closed);
	});

	test('subscribe with empty groups is treated as no groups', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		registry.subscribe(stream, { channels: ['ch'], groups: [] });

		const closed = registry.close_by_identity('anything');
		assert.strictEqual(closed, 0);
		assert.ok(!stream.closed);
	});
});

describe('SseRegistry.close_all', () => {
	test('closes every subscriber, with or without an identity, pending ones included', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const scoped = create_mock_stream<string>();
		const grouped = create_mock_stream<string>();
		const anonymous = create_mock_stream<string>();
		registry.subscribe(scoped, { scope: 'session_a' });
		registry.subscribe(grouped, { groups: ['account_a'] });
		registry.subscribe(anonymous);
		const pending = registry.subscribe_pending({ scope: 'session_b', required_roles: [] });

		assert.strictEqual(registry.close_all(), 4);
		assert.ok(scoped.closed && grouped.closed && anonymous.closed);
		assert.strictEqual(registry.count, 0);
		assert.strictEqual(registry.pending_count, 0);
		assert.strictEqual(registry.admit(pending, create_mock_stream<string>()), false);
		assert.strictEqual(registry.close_all(), 0);
	});

	test('a stream whose close throws does not spare the rest', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const boom = new Error('controller already closed');
		const before = create_mock_stream<string>();
		const after = create_mock_stream<string>();
		registry.subscribe(before);
		registry.subscribe({
			send() {},
			close() {
				throw boom;
			},
			on_close() {}
		});
		registry.subscribe(after);

		assert.throws(() => registry.close_all(), boom);
		assert.ok(before.closed);
		assert.ok(after.closed, 'the stream after the throw was closed');
		assert.strictEqual(registry.count, 0);
		// closing even though a close threw: a later registration is born closed
		assert.strictEqual(registry.closing, true);
	});
});

describe('SseRegistry born-closed registrations', () => {
	test('a pending registration after close_all is never registered and is refused at admission', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		assert.strictEqual(registry.closing, false);
		registry.close_all();
		assert.strictEqual(registry.closing, true);

		const pending = registry.subscribe_pending({
			scope: 'session_a',
			groups: ['account_a'],
			required_roles: []
		});
		assert.strictEqual(registry.pending_count, 0, 'never registered');
		const stream = create_mock_stream<string>();
		assert.strictEqual(registry.admit(pending, stream), false);
		assert.strictEqual(registry.count, 0);
		registry.broadcast('any', 'frame');
		assert.deepStrictEqual(stream.sent, []);
		pending.unsubscribe(); // still idempotent
	});

	test('a one-step subscribe after close_all closes its stream at once', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		registry.close_all();

		const stream = create_mock_stream<string>();
		const unsubscribe = registry.subscribe(stream, { scope: 'session_a' });
		assert.ok(stream.closed, 'closed before subscribe returns');
		assert.strictEqual(registry.count, 0);
		registry.broadcast('any', 'frame');
		assert.deepStrictEqual(stream.sent, []);
		unsubscribe();
	});
});

describe('SseRegistry max_per_scope', () => {
	test('refuses a cap that is neither null nor a positive integer', () => {
		for (const max_per_scope of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			assert.throws(
				() => new SseRegistry({ max_per_scope }),
				/max_per_scope must be a positive integer or null/,
				String(max_per_scope)
			);
		}
	});

	test('closes oldest subscriber when scope cap is reached', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 5 });
		const streams: Array<ReturnType<typeof create_mock_stream<string>>> = [];

		for (let i = 0; i < 6; i++) {
			const stream = create_mock_stream<string>();
			streams.push(stream);
			registry.subscribe(stream, { channels: ['ch'], scope: 'session_a' });
		}

		// only 5 subscribers — oldest (streams[0]) was closed on the 6th subscribe
		assert.strictEqual(registry.count, 5);
		assert.ok(streams[0]!.closed, 'oldest stream should be closed');
		for (let i = 1; i < 6; i++) {
			assert.ok(!streams[i]!.closed, `stream ${i} should still be open`);
		}
	});

	test('does not close subscribers for other scopes when cap is reached', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 2 });
		const a1 = create_mock_stream<string>();
		const a2 = create_mock_stream<string>();
		const b1 = create_mock_stream<string>();
		const a3 = create_mock_stream<string>();

		registry.subscribe(a1, { channels: ['ch'], scope: 'session_a' });
		registry.subscribe(a2, { channels: ['ch'], scope: 'session_a' });
		registry.subscribe(b1, { channels: ['ch'], scope: 'session_b' });
		registry.subscribe(a3, { channels: ['ch'], scope: 'session_a' });

		assert.ok(a1.closed, 'oldest session_a subscriber closed');
		assert.ok(!a2.closed);
		assert.ok(!b1.closed, 'other-scope subscriber untouched');
		assert.ok(!a3.closed);
		assert.strictEqual(registry.count, 3);
	});

	test('groups are NOT subject to the cap — many subscribers can share a group', () => {
		// This is the core of the scope/groups split: the cap only applies to
		// scope. A shared group identity (like account_id) is for coarse close
		// targeting, not for resource capping.
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 2 });
		const streams: Array<ReturnType<typeof create_mock_stream<string>>> = [];

		// Five unique scopes all sharing one group — each scope is at the cap
		// of 1 subscriber (well under 2), so none should be evicted.
		for (let i = 0; i < 5; i++) {
			const stream = create_mock_stream<string>();
			streams.push(stream);
			registry.subscribe(stream, {
				channels: ['ch'],
				scope: `session_${i}`,
				groups: ['account_a']
			});
		}

		assert.strictEqual(registry.count, 5);
		for (let i = 0; i < 5; i++) assert.ok(!streams[i]!.closed);

		// One close_by_identity on the shared group closes all.
		const closed = registry.close_by_identity('account_a');
		assert.strictEqual(closed, 5);
	});

	test('null (default) disables the cap', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		for (let i = 0; i < 20; i++) {
			registry.subscribe(create_mock_stream<string>(), { channels: ['ch'], scope: 'session_a' });
		}
		assert.strictEqual(registry.count, 20);
	});

	test('an evicted stream whose close throws is still removed, and the admission stands', () => {
		expect_logged_error(
			'error closing a stream evicted by the cap: Error: controller already closed'
		);
		const log = new Logger('test', { level: 'off' });
		const log_error = vi.spyOn(log, 'error');
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 1, log });
		const boom = new Error('controller already closed');
		let throwing_sends = 0;
		registry.subscribe(
			{
				send() {
					throwing_sends++;
				},
				close() {
					throw boom;
				},
				on_close() {}
			},
			{ channels: ['ch'], scope: 'session_a' }
		);
		const newcomer = create_mock_stream<string>();

		const pending = registry.subscribe_pending({
			channels: ['ch'],
			scope: 'session_a',
			required_roles: []
		});
		assert.strictEqual(registry.admit(pending, newcomer), true, 'admitted despite the throw');

		assert.strictEqual(registry.count, 1, 'the evicted stream is gone');
		registry.broadcast('ch', 'after');
		assert.strictEqual(throwing_sends, 0, 'the evicted stream receives nothing more');
		assert.deepStrictEqual(newcomer.sent, ['after']);
		assert.strictEqual(log_error.mock.calls.length, 1);
		assert.strictEqual(log_error.mock.calls[0]![1], boom);
		assert.strictEqual(registry.close_by_identity('session_a'), 1, 'only the newcomer is left');
	});

	// a stream's close listeners run inside its eviction, and may close others
	test('admit refuses a registration that the eviction closed', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 1 });
		registry.subscribe(
			{ ...create_mock_stream<string>(), close: () => void registry.close_by_identity('acct') },
			{ scope: 'session_a' }
		);
		const pending = registry.subscribe_pending({
			scope: 'session_a',
			groups: ['acct'],
			required_roles: []
		});
		assert.isFalse(registry.admit(pending, create_mock_stream<string>()));
		assert.strictEqual(registry.count, 0);
	});

	test('admit refuses once the eviction left the registry closing', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 1 });
		registry.subscribe(
			{ ...create_mock_stream<string>(), close: () => void registry.close_all() },
			{ scope: 'session_a' }
		);
		const pending = registry.subscribe_pending({ scope: 'session_a', required_roles: [] });
		assert.isFalse(registry.admit(pending, create_mock_stream<string>()));
	});

	test('subscribe closes its stream once the eviction left the registry closing', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 1 });
		registry.subscribe(
			{ ...create_mock_stream<string>(), close: () => void registry.close_all() },
			{ scope: 'session_a' }
		);
		const stream = create_mock_stream<string>();
		registry.subscribe(stream, { scope: 'session_a' });
		assert.isTrue(stream.closed);
		assert.strictEqual(registry.count, 0);
	});

	test('subscribe closes its stream when the eviction closed its registration', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 1 });
		registry.subscribe(
			{ ...create_mock_stream<string>(), close: () => void registry.close_by_identity('acct') },
			{ scope: 'session_a', groups: ['acct'] }
		);
		const stream = create_mock_stream<string>();
		registry.subscribe(stream, { scope: 'session_a', groups: ['acct'] });
		assert.isTrue(stream.closed);
		assert.strictEqual(registry.count, 0);
	});

	test('subscribers without a scope are not subject to the cap', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 2 });
		for (let i = 0; i < 10; i++) {
			registry.subscribe(create_mock_stream<string>(), { channels: ['ch'] });
		}
		assert.strictEqual(registry.count, 10);
	});
});

describe('SseRegistry two-phase registration', () => {
	test('a pending subscription receives nothing until admitted', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		const pending = registry.subscribe_pending({
			channels: ['ch'],
			scope: 'session_a',
			required_roles: []
		});

		assert.strictEqual(registry.count, 0, 'a pending registration is not an open stream');
		assert.strictEqual(registry.pending_count, 1);
		registry.broadcast('ch', 'before');
		assert.deepStrictEqual(stream.sent, []);

		assert.strictEqual(registry.admit(pending, stream), true);

		assert.strictEqual(registry.count, 1);
		assert.strictEqual(registry.pending_count, 0);
		registry.broadcast('ch', 'after');
		assert.deepStrictEqual(stream.sent, ['after'], 'nothing was queued for it while pending');
	});

	test('every close reaches a pending subscription', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const by_scope = registry.subscribe_pending({
			scope: 'session_a',
			groups: ['account_a'],
			required_roles: []
		});
		const by_group = registry.subscribe_pending({
			scope: 'session_b',
			groups: ['account_b'],
			required_roles: []
		});
		const untouched = registry.subscribe_pending({
			scope: 'session_c',
			groups: ['account_c'],
			required_roles: []
		});

		assert.strictEqual(registry.close_by_identity('session_a'), 1);
		assert.strictEqual(registry.close_by_identity('account_b'), 1);
		assert.strictEqual(registry.pending_count, 1);

		assert.strictEqual(registry.admit(by_scope, create_mock_stream<string>()), false);
		assert.strictEqual(registry.admit(by_group, create_mock_stream<string>()), false);
		assert.strictEqual(registry.admit(untouched, create_mock_stream<string>()), true);
		assert.strictEqual(registry.count, 1);
	});

	test('a subscription closed while pending is refused and evicts nothing', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 1 });
		const live = create_mock_stream<string>();
		registry.subscribe(live, { scope: 'session_a', groups: ['account_a'] });
		const pending = registry.subscribe_pending({
			scope: 'session_a',
			groups: ['tab_b'],
			required_roles: []
		});

		assert.strictEqual(registry.close_by_identity('tab_b'), 1);
		const stream = create_mock_stream<string>();
		assert.strictEqual(registry.admit(pending, stream), false);

		assert.ok(!live.closed, 'a refused admission evicts nothing');
		assert.strictEqual(registry.count, 1);
		registry.broadcast('ch', 'x');
		assert.deepStrictEqual(stream.sent, [], 'the refused stream was never attached');
	});

	test('the cap evicts at admission, not at registration', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 1 });
		const live = create_mock_stream<string>();
		registry.subscribe(live, { scope: 'session_a' });

		const pending = registry.subscribe_pending({ scope: 'session_a', required_roles: [] });
		assert.ok(!live.closed, 'registering pending closes nothing');

		assert.strictEqual(registry.admit(pending, create_mock_stream<string>()), true);
		assert.ok(live.closed);
		assert.strictEqual(registry.count, 1);
	});

	test('pending subscriptions do not count toward the cap', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 2 });
		const live = create_mock_stream<string>();
		registry.subscribe(live, { scope: 'session_a' });
		for (let i = 0; i < 5; i++)
			registry.subscribe_pending({ scope: 'session_a', required_roles: [] });

		registry.subscribe(create_mock_stream<string>(), { scope: 'session_a' });

		assert.ok(!live.closed, 'two admitted streams fit under a cap of two');
		assert.strictEqual(registry.count, 2);
		assert.strictEqual(registry.pending_count, 5);
	});

	test('the cap never evicts a pending subscription', () => {
		const registry: SseRegistry<string> = new SseRegistry({ max_per_scope: 1 });
		// registered first, so it is the scope's oldest entry
		const pending = registry.subscribe_pending({ scope: 'session_a', required_roles: [] });
		const first = create_mock_stream<string>();
		registry.subscribe(first, { scope: 'session_a' });
		const second = create_mock_stream<string>();
		registry.subscribe(second, { scope: 'session_a' });

		assert.ok(first.closed);
		assert.strictEqual(registry.pending_count, 1);

		// and admitting it later supersedes the admitted one in turn
		assert.strictEqual(registry.admit(pending, create_mock_stream<string>()), true);
		assert.ok(second.closed);
		assert.strictEqual(registry.count, 1);
	});

	test('unsubscribe removes a pending registration, and its admission is refused', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const pending = registry.subscribe_pending({ scope: 'session_a', required_roles: [] });

		pending.unsubscribe();

		assert.strictEqual(registry.pending_count, 0);
		assert.strictEqual(registry.admit(pending, create_mock_stream<string>()), false);
		assert.strictEqual(registry.count, 0);
	});

	test('unsubscribe removes an admitted subscription', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const stream = create_mock_stream<string>();
		const pending = registry.subscribe_pending({ channels: ['ch'], required_roles: [] });
		registry.admit(pending, stream);

		pending.unsubscribe();

		assert.strictEqual(registry.count, 0);
		registry.broadcast('ch', 'x');
		assert.deepStrictEqual(stream.sent, []);
	});

	test('admit refuses a pending subscription from another registry', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const other: SseRegistry<string> = new SseRegistry();
		const pending = other.subscribe_pending({ scope: 'session_a', required_roles: [] });

		assert.strictEqual(registry.admit(pending, create_mock_stream<string>()), false);
		assert.strictEqual(registry.count, 0);
		assert.strictEqual(other.pending_count, 1, 'its own registration is untouched');
	});

	test('admit refuses a subscription that is already admitted', () => {
		const registry: SseRegistry<string> = new SseRegistry();
		const first = create_mock_stream<string>();
		const second = create_mock_stream<string>();
		const pending = registry.subscribe_pending({ channels: ['ch'], required_roles: [] });

		assert.strictEqual(registry.admit(pending, first), true);
		assert.strictEqual(registry.admit(pending, second), false);

		registry.broadcast('ch', 'x');
		assert.deepStrictEqual(first.sent, ['x']);
		assert.deepStrictEqual(second.sent, []);
		assert.strictEqual(registry.count, 1);
	});
});
