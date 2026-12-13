/**
 * Tests for `PresenceClient` and `PresenceSetState` — the one-request-at-a-time
 * runner and its order (what's owed, then holds, then watches), batching at
 * `PRESENCE_SET_IDS_MAX` and to the room left under the connection's bounds,
 * following the connection and dropping an answer
 * from a connection since replaced, denials and the backoff, ends and losses
 * never taken again on their own, the `seq` buffer and drop, the
 * `watching_since` token, listeners, and dispose.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import type { Uuid } from '#lib/primitive_schemas.ts';
import type { JsonrpcErrorCode, JsonrpcErrorObject } from '#lib/http/jsonrpc.ts';
import { JSONRPC_ERROR_CODES, jsonrpc_error_messages } from '#lib/http/jsonrpc_errors.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '#lib/http/error_schemas.ts';
import {
	DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION,
	ERROR_PRESENCE_HOLD_LIMIT,
	ERROR_PRESENCE_WATCH_LIMIT,
	PRESENCE_SET_IDS_MAX
} from '#lib/actions/presence_action_specs.ts';
import {
	DEFAULT_PRESENCE_RETRY_DELAY_MAX_MS,
	DEFAULT_PRESENCE_RETRY_DELAY_MS,
	PresenceClient,
	type PresenceClientOptions
} from '#lib/actions/presence_client.svelte.ts';

import {
	create_fake_presence_rpc,
	named,
	rate_limited,
	refusal,
	watched
} from './presence_client_fakes.ts';
import { create_fake_timers, settle } from '../fake_timers.ts';

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;
const PORCH = 'porch';
const BARN = 'barn';
const MILL = 'mill';

/** A client over a fake rpc and fake timers, with a log of what its listener heard. */
const setup = (options?: PresenceClientOptions) => {
	const fake = create_fake_presence_rpc();
	const timers = create_fake_timers();
	const client = new PresenceClient(fake.rpc, { ...timers, ...options });
	client.sync_connection();
	const heard: Array<string> = [];
	client.add_listener({
		watched: (set) => heard.push(`watched ${set.set_id}`),
		watch_ended: (set, reason) => heard.push(`watch_ended ${set.set_id} ${reason}`),
		hold_lost: (set, reason) => heard.push(`hold_lost ${set.set_id} ${reason}`)
	});
	return { ...fake, timers, client, heard };
};

const joined = (set_id: string, seq: number, actor_id: Uuid) => ({
	set_id,
	seq,
	member: { actor_id }
});
const left = (set_id: string, seq: number, actor_id: Uuid) => ({ set_id, seq, actor_id });

describe('PresenceClient watches', () => {
	test('the sets wanted go in one watch; one answer, one token', async () => {
		const { client, take, calls } = setup();
		const porch = client.set(PORCH);
		const barn = client.set(BARN);
		void porch.watch();
		void barn.watch();
		const call = take('presence_watch');
		assert.deepEqual(call.set_ids, [PORCH], 'the first goes at once');
		assert.isNull(porch.watching_since, 'not until it answers');
		assert.isTrue(porch.hears, 'wanted, its watch on its way');
		call.answer_all();
		await settle();
		const second = take('presence_watch');
		assert.deepEqual(second.set_ids, [BARN], 'the next one waits for the answer');
		second.answer_all();
		await settle();
		assert.isTrue(porch.watching);
		assert.isTrue(barn.watching);
		assert.isTrue(barn.watching_since! > porch.watching_since!, 'a later answer, a later token');
		assert.strictEqual(calls.length, 0, 'nothing more to send');
	});

	test('sets wanted while nothing runs share one batch and one token', async () => {
		const { client, take, set_connection } = setup();
		set_connection(null);
		client.sync_connection();
		const porch = client.set(PORCH);
		const barn = client.set(BARN);
		void porch.watch();
		void barn.watch();
		set_connection({});
		client.sync_connection();
		const call = take('presence_watch');
		assert.deepEqual(call.set_ids, [PORCH, BARN]);
		call.answer_all();
		await settle();
		assert.isNotNull(porch.watching_since);
		assert.strictEqual(barn.watching_since, porch.watching_since);
	});

	test('nothing goes out while the socket is down', async () => {
		const { client, calls, set_connection } = setup();
		set_connection(null);
		client.sync_connection();
		void client.set(PORCH).watch();
		void client.set(PORCH).hold();
		await settle();
		assert.strictEqual(calls.length, 0);
		set_connection({});
		client.sync_connection();
		assert.strictEqual(calls.length, 1);
	});

	test('a batch names at most PRESENCE_SET_IDS_MAX sets', async () => {
		const { client, take, set_connection } = setup({
			max_watches_per_connection: PRESENCE_SET_IDS_MAX + 1
		});
		set_connection(null);
		client.sync_connection();
		const ids = Array.from({ length: PRESENCE_SET_IDS_MAX + 1 }, (_, i) => `set_${i}`);
		for (const id of ids) void client.set(id).watch();
		set_connection({});
		client.sync_connection();
		const first = take('presence_watch');
		assert.deepEqual(first.set_ids, ids.slice(0, PRESENCE_SET_IDS_MAX));
		first.answer_all();
		await settle();
		const second = take('presence_watch');
		assert.deepEqual(second.set_ids, ids.slice(PRESENCE_SET_IDS_MAX));
	});

	test('an unwatch drops the members at once and goes before the next watch', async () => {
		const { client, take, sent } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').resolve(
			watched([PORCH], [{ set_id: PORCH, seq: 2, members: [{ actor_id: ADA }] }])
		);
		await settle();
		assert.deepEqual(porch.members, [{ actor_id: ADA }]);
		void porch.unwatch();
		assert.isFalse(porch.watching);
		assert.deepEqual(porch.members, []);
		assert.isNull(porch.seq);
		assert.isNull(porch.watching_since);
		void porch.watch();
		take('presence_unwatch').answer_all();
		await settle();
		take('presence_watch').answer_all();
		await settle();
		assert.deepEqual(sent, [
			`presence_watch: ${PORCH}`,
			`presence_unwatch: ${PORCH}`,
			`presence_watch: ${PORCH}`
		]);
		assert.isTrue(porch.watching);
	});

	test('a set unwatched and watched again while its watch is in flight sends that one watch', async () => {
		const { client, take, calls } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		void porch.unwatch();
		void porch.watch();
		take('presence_watch').answer_all();
		await settle();
		assert.strictEqual(calls.length, 0);
		assert.isTrue(porch.watching);
	});

	test('a watch answered after an unwatch is owed the server', async () => {
		const { client, take, calls } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		void porch.unwatch();
		take('presence_watch').answer_all();
		await settle();
		assert.isFalse(porch.watching);
		take('presence_unwatch').answer_all();
		await settle();
		assert.strictEqual(calls.length, 0);
	});

	test('a set the answer leaves out is denied, still wanted, and asked again only on the next connection', async () => {
		const { client, take, calls, set_connection } = setup();
		const porch = client.set(PORCH);
		const barn = client.set(BARN);
		void porch.watch();
		void barn.watch();
		take('presence_watch').resolve(watched([]));
		await settle();
		take('presence_watch').resolve(watched([BARN]));
		await settle();
		assert.isTrue(porch.watch_denied);
		assert.isTrue(porch.want_watch);
		assert.isFalse(porch.hears);
		assert.isTrue(barn.hears);
		client.sync_connection();
		await settle();
		assert.strictEqual(calls.length, 0, 'not asked again on this connection');

		set_connection({});
		client.sync_connection();
		assert.isFalse(porch.watch_denied, 'a new connection forgets the denial');
		assert.deepEqual(take('presence_watch').set_ids, [PORCH, BARN]);
	});

	test('a watch call retries a denied set', async () => {
		const { client, take } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').resolve(watched([]));
		await settle();
		assert.isTrue(porch.watch_denied);
		void porch.watch();
		take('presence_watch').answer_all();
		await settle();
		assert.isTrue(porch.watching);
	});

	test('an unwatch refused is forgotten', async () => {
		const { client, take, calls } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').answer_all();
		await settle();
		void porch.unwatch();
		take('presence_unwatch').resolve({
			ok: false,
			error: jsonrpc_error_messages.internal_error()
		});
		await settle();
		assert.strictEqual(calls.length, 0);
		assert.isFalse(porch.watching);
	});
});

describe('PresenceClient refusals', () => {
	test('a refused watch is retried on a growing backoff; one at the limit is denied', async () => {
		const { client, take, calls, timers } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').resolve(rate_limited());
		await settle();
		assert.deepEqual(timers.pending(), [DEFAULT_PRESENCE_RETRY_DELAY_MS]);
		assert.isNotNull(porch.watch_error);
		assert.isFalse(porch.watch_denied, 'a backoff is no denial');
		client.sync_connection();
		await settle();
		assert.strictEqual(calls.length, 0, 'waits out the delay');
		timers.fire_all();
		take('presence_watch').resolve(rate_limited());
		await settle();
		assert.deepEqual(timers.pending(), [DEFAULT_PRESENCE_RETRY_DELAY_MS * 2], 'the next is longer');
		timers.fire_all();
		take('presence_watch').resolve(refusal(ERROR_PRESENCE_WATCH_LIMIT));
		await settle();
		assert.deepEqual(timers.pending(), [], 'the limit is not retried');
		assert.isTrue(porch.watch_denied);
		assert.strictEqual(
			(porch.watch_error?.data as { reason: string }).reason,
			ERROR_PRESENCE_WATCH_LIMIT
		);
		assert.strictEqual(calls.length, 0);
	});

	test('the backoff stops at its maximum, and an admitted answer starts it again', async () => {
		const { client, take, timers } = setup({ retry_delay_ms: 10, retry_delay_max_ms: 25 });
		const porch = client.set(PORCH);
		void porch.watch();
		const delays: Array<number> = [];
		for (let i = 0; i < 3; i++) {
			take('presence_watch').resolve({ ok: false, error: jsonrpc_error_messages.internal_error() });
			await settle();
			delays.push(...timers.pending());
			timers.fire_all();
		}
		assert.deepEqual(delays, [10, 20, 25]);
		take('presence_watch').answer_all();
		await settle();
		void client.set(BARN).watch();
		take('presence_watch').resolve({ ok: false, error: jsonrpc_error_messages.internal_error() });
		await settle();
		assert.deepEqual(timers.pending(), [10]);
		assert.isAtLeast(DEFAULT_PRESENCE_RETRY_DELAY_MAX_MS, DEFAULT_PRESENCE_RETRY_DELAY_MS * 2);
	});

	test('owed unwatches go out while a backoff waits', async () => {
		const { client, take, timers } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').answer_all();
		await settle();
		void client.set(BARN).watch();
		take('presence_watch').resolve(rate_limited());
		await settle();
		assert.strictEqual(timers.pending().length, 1);
		void porch.unwatch();
		take('presence_unwatch').answer_all();
		await settle();
	});

	test("a refused batch's backoff doesn't hold up the next connection", async () => {
		const { client, take, timers, set_connection } = setup();
		void client.set(PORCH).watch();
		take('presence_watch').resolve(rate_limited());
		await settle();
		assert.strictEqual(timers.pending().length, 1);
		set_connection({});
		client.sync_connection();
		assert.deepEqual(timers.pending(), [], 'the old retry is gone');
		take('presence_watch');
	});

	test('a hold at its limit is denied; a rate-limited one goes again after the backoff', async () => {
		const { client, take, calls, timers } = setup();
		const porch = client.set(PORCH);
		void porch.hold();
		take('presence_hold').resolve(rate_limited());
		await settle();
		assert.strictEqual(calls.length, 0);
		timers.fire_all();
		take('presence_hold').resolve(refusal(ERROR_PRESENCE_HOLD_LIMIT));
		await settle();
		assert.isTrue(porch.hold_denied);
		assert.deepEqual(timers.pending(), []);
		assert.strictEqual(calls.length, 0);
		assert.isFalse(porch.held);
	});
});

describe("PresenceClient and the connection's bounds", () => {
	/** The refusal the server answers a batch past the connection's bound, and the client marks. */
	const assert_past_limit = (
		error: JsonrpcErrorObject | null,
		reason: typeof ERROR_PRESENCE_WATCH_LIMIT | typeof ERROR_PRESENCE_HOLD_LIMIT
	) => {
		assert.ok(error);
		assert.strictEqual(error.code, JSONRPC_ERROR_CODES.conflict);
		assert.strictEqual((error.data as { reason: string }).reason, reason);
	};

	test('more sets wanted than the default bound on an open socket: the room left is watched, the rest denied', async () => {
		const { client, take, calls } = setup();
		const first = client.set('set_0');
		void first.watch();
		take('presence_watch').answer_all();
		await settle();
		assert.isTrue(first.watching);
		const ids = Array.from(
			{ length: DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION },
			(_, i) => `set_${i + 1}`
		);
		for (const id of ids) void client.set(id).watch();
		// the first wanted goes alone, as the runner kicks
		take('presence_watch').answer_all();
		await settle();
		const batch = take('presence_watch');
		assert.deepEqual(
			batch.set_ids,
			ids.slice(1, DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION - 1),
			'two watches are live, so the batch takes the room left'
		);
		batch.answer_all();
		await settle();
		assert.strictEqual(calls.length, 0, 'the set past the bound is not asked');
		const past = client.set(ids.at(-1)!);
		assert.isFalse(past.watching);
		assert.isTrue(past.watch_denied);
		assert.isFalse(past.hears);
		assert_past_limit(past.watch_error, ERROR_PRESENCE_WATCH_LIMIT);
		const watching = [...client.sets.values()].filter((s) => s.watching).length;
		assert.strictEqual(watching, DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION);
	});

	test('the earliest-made sets take the room; a set left out frees its place for the next', async () => {
		const { client, take, sent } = setup({ max_watches_per_connection: 3 });
		const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map((id) => client.set(id));
		for (const s of [a, b, c, d, e]) void s!.watch();
		// `a` went alone, before the others were wanted
		take('presence_watch').answer_all();
		await settle();
		const second = take('presence_watch');
		assert.deepEqual(second.set_ids, ['b', 'c']);
		second.resolve(watched(['c']));
		await settle();
		assert.isTrue(b!.watch_denied, 'left out of the answer');
		take('presence_watch').answer_all();
		await settle();
		assert.isTrue(d!.watching);
		assert.isTrue(e!.watch_denied, 'past the bound');
		assert_past_limit(e!.watch_error, ERROR_PRESENCE_WATCH_LIMIT);
		assert.deepEqual(sent, ['presence_watch: a', 'presence_watch: b,c', 'presence_watch: d']);

		// room freed is not taken on its own; the next `watch` asks
		void a!.unwatch();
		take('presence_unwatch').answer_all();
		await settle();
		assert.isTrue(e!.watch_denied);
		void e!.watch();
		const again = take('presence_watch');
		assert.deepEqual(again.set_ids, ['e']);
		again.answer_all();
		await settle();
		assert.isTrue(e!.watching);
		assert.isNull(e!.watch_error);
	});

	test('a set past the bound is asked again on the next connection', async () => {
		const { client, take, calls, set_connection } = setup({ max_watches_per_connection: 1 });
		const [a, b] = [client.set('a'), client.set('b')];
		void a.watch();
		void b.watch();
		take('presence_watch').answer_all();
		await settle();
		assert.isTrue(b.watch_denied);
		assert.strictEqual(calls.length, 0);
		set_connection({});
		client.sync_connection();
		assert.isFalse(b.watch_denied, 'a new connection is a fresh bound');
		const next = take('presence_watch');
		assert.deepEqual(next.set_ids, ['a'], 'the same set takes the room');
		next.answer_all();
		await settle();
		assert.isTrue(a.watching);
		assert.isTrue(b.watch_denied);
	});

	test('holds take the room left under their own bound; the rest are denied', async () => {
		const { client, take, calls } = setup({ max_holds_per_connection: 2 });
		const [a, b, c] = ['a', 'b', 'c'].map((id) => client.set(id));
		for (const s of [a, b, c]) void s!.hold();
		take('presence_hold').answer_all();
		await settle();
		const second = take('presence_hold');
		assert.deepEqual(second.set_ids, ['b']);
		second.answer_all();
		await settle();
		assert.strictEqual(calls.length, 0);
		assert.isTrue(a!.held);
		assert.isTrue(b!.held);
		assert.isTrue(c!.hold_denied);
		assert_past_limit(c!.hold_error, ERROR_PRESENCE_HOLD_LIMIT);
	});

	test('a bound of zero denies every want without a request', async () => {
		const { client, calls } = setup({ max_watches_per_connection: 0, max_holds_per_connection: 0 });
		const a = client.set('a');
		await a.watch();
		await a.hold();
		assert.strictEqual(calls.length, 0);
		assert.isTrue(a.watch_denied);
		assert.isTrue(a.hold_denied);
	});

	test('a bound that is not a non-negative integer throws', () => {
		const fake = create_fake_presence_rpc();
		assert.throws(() => new PresenceClient(fake.rpc, { max_watches_per_connection: -1 }));
		assert.throws(() => new PresenceClient(fake.rpc, { max_holds_per_connection: 1.5 }));
	});
});

describe('PresenceClient refusal kinds', () => {
	const refused = (
		code: JsonrpcErrorCode,
		data?: unknown
	): { ok: false; error: JsonrpcErrorObject } => ({
		ok: false,
		error: { code, message: 'refused', data }
	});

	for (const [label, code] of [
		['rate_limited', JSONRPC_ERROR_CODES.rate_limited],
		['internal_error', JSONRPC_ERROR_CODES.internal_error],
		['service_unavailable', JSONRPC_ERROR_CODES.service_unavailable],
		['timeout', JSONRPC_ERROR_CODES.timeout],
		['queue_overflow', JSONRPC_ERROR_CODES.queue_overflow]
	] as const) {
		test(`${label} is transient: the watch backs off and goes again`, async () => {
			const { client, take, timers } = setup();
			const porch = client.set(PORCH);
			void porch.watch();
			take('presence_watch').resolve(refused(code));
			await settle();
			assert.isFalse(porch.watch_denied);
			assert.strictEqual(porch.watch_error?.code, code);
			assert.strictEqual(timers.pending().length, 1);
			timers.fire_all();
			take('presence_watch').answer_all();
			await settle();
			assert.isTrue(porch.watching);
		});
	}

	for (const [label, error] of [
		[
			'credential_type_required',
			refused(JSONRPC_ERROR_CODES.forbidden, { reason: ERROR_CREDENTIAL_TYPE_REQUIRED })
		],
		['method_not_found', refused(JSONRPC_ERROR_CODES.method_not_found)],
		['invalid_params', refused(JSONRPC_ERROR_CODES.invalid_params)],
		['presence_watch_limit', refusal(ERROR_PRESENCE_WATCH_LIMIT)]
	] as const) {
		test(`${label} denies the watch until the next connection, with no backoff`, async () => {
			const { client, take, calls, timers, set_connection } = setup();
			const porch = client.set(PORCH);
			void porch.watch();
			take('presence_watch').resolve(error);
			await settle();
			assert.isTrue(porch.watch_denied);
			assert.strictEqual(porch.watch_error, error.error);
			assert.deepEqual(timers.pending(), []);
			assert.strictEqual(calls.length, 0);
			set_connection({});
			client.sync_connection();
			take('presence_watch');
		});
	}

	test('a hold refused other than transiently is denied too', async () => {
		const { client, take, calls, timers } = setup();
		const porch = client.set(PORCH);
		void porch.hold();
		take('presence_hold').resolve(refused(JSONRPC_ERROR_CODES.method_not_found));
		await settle();
		assert.isTrue(porch.hold_denied);
		assert.deepEqual(timers.pending(), []);
		assert.strictEqual(calls.length, 0);
	});

	test("a rate_limited refusal's retry_after is waited out when longer than the backoff", async () => {
		const { client, take, timers } = setup();
		void client.set(PORCH).watch();
		take('presence_watch').resolve(refused(JSONRPC_ERROR_CODES.rate_limited, { retry_after: 30 }));
		await settle();
		assert.deepEqual(timers.pending(), [30_000]);
		timers.fire_all();
		take('presence_watch').resolve(refused(JSONRPC_ERROR_CODES.rate_limited, { retry_after: 0.5 }));
		await settle();
		assert.deepEqual(
			timers.pending(),
			[DEFAULT_PRESENCE_RETRY_DELAY_MS * 2],
			'a shorter retry_after waits the backoff'
		);
	});

	test('a refusal answered after dispose schedules nothing', async () => {
		const { client, take, timers } = setup();
		void client.set(PORCH).watch();
		const call = take('presence_watch');
		const disposed = client.dispose();
		call.resolve(rate_limited());
		await disposed;
		assert.deepEqual(timers.pending(), []);
	});
});

describe('PresenceClient connections', () => {
	test('a new connection watches and holds again, with a new token', async () => {
		const { client, take, set_connection } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		void porch.hold();
		take('presence_watch').answer_all();
		await settle();
		take('presence_hold').answer_all();
		await settle();
		assert.isTrue(porch.held);
		const first = porch.watching_since!;
		set_connection(null);
		client.sync_connection();
		assert.isFalse(porch.watching, 'gone with the connection');
		assert.isFalse(porch.held);
		assert.isNull(porch.watching_since);
		set_connection({});
		client.sync_connection();
		take('presence_hold').answer_all();
		await settle();
		take('presence_watch').answer_all();
		await settle();
		assert.isTrue(porch.held);
		assert.isTrue(porch.watching_since! > first);
	});

	test('an answer from a connection since replaced is dropped', async () => {
		const { client, take, calls, set_connection } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		const stale = take('presence_watch');
		set_connection({});
		client.sync_connection();
		stale.answer_all();
		await settle();
		assert.isFalse(porch.watching);
		assert.isNull(porch.watching_since);
		const fresh = take('presence_watch');
		assert.strictEqual(calls.length, 0);
		fresh.answer_all();
		await settle();
		assert.isTrue(porch.watching);
	});

	test('a hold answered on a connection since gone is dropped, and held again on the new one', async () => {
		const { client, take, set_connection } = setup();
		const porch = client.set(PORCH);
		void porch.hold();
		const stale = take('presence_hold');
		set_connection({});
		client.sync_connection();
		stale.answer_all();
		await settle();
		assert.isFalse(porch.held);
		take('presence_hold').answer_all();
		await settle();
		assert.isTrue(porch.held);
	});

	test('a connection replaced mid-unwatch watches afresh once the old request settles', async () => {
		const { client, take, sent, set_connection } = setup();
		const porch = client.set(PORCH);
		const barn = client.set(BARN);
		void porch.watch();
		void barn.watch();
		take('presence_watch').answer_all();
		await settle();
		take('presence_watch').answer_all();
		await settle();
		void barn.unwatch();
		const stale = take('presence_unwatch');
		set_connection({});
		client.sync_connection();
		// the runner waits on the request in flight (on a real socket, the close fails it)
		stale.resolve({ ok: false, error: jsonrpc_error_messages.internal_error() });
		await settle();
		take('presence_watch').answer_all();
		await settle();
		assert.deepEqual(sent.slice(3), [`presence_watch: ${PORCH}`]);
		assert.isTrue(porch.watching);
		assert.isFalse(barn.watching);
	});
});

describe('PresenceClient ends and losses', () => {
	test('presence_watch_ended ends the watch, which is not taken again; another set is ignored', async () => {
		const { client, take, calls, heard, set_connection } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').answer_all();
		await settle();
		client.receive('presence_watch_ended', { set_id: 'yard', reason: 'removed' });
		assert.isTrue(porch.watching);
		client.receive('presence_watch_ended', { set_id: PORCH, reason: 'removed' });
		assert.isFalse(porch.watching);
		assert.isFalse(porch.want_watch);
		assert.isFalse(porch.hears);
		assert.strictEqual(porch.watch_ended, 'removed');
		assert.deepEqual(heard, [`watched ${PORCH}`, `watch_ended ${PORCH} removed`]);
		await settle();
		assert.strictEqual(calls.length, 0, 'no unwatch for a watch the server ended');
		set_connection({});
		client.sync_connection();
		assert.strictEqual(calls.length, 0, 'nor a watch on the next connection');
		void porch.watch();
		assert.isNull(porch.watch_ended);
		take('presence_watch');
	});

	test('presence_hold_lost ends the hold for this connection; the next one holds again', async () => {
		const { client, take, calls, heard, set_connection } = setup();
		const porch = client.set(PORCH);
		void porch.hold();
		take('presence_hold').answer_all();
		await settle();
		assert.isTrue(porch.held);
		client.receive('presence_hold_lost', { set_id: PORCH, actor_id: ADA, reason: 'withdrawn' });
		assert.isFalse(porch.held);
		assert.isTrue(porch.want_hold, 'still wanted');
		assert.strictEqual(porch.hold_lost, 'withdrawn');
		assert.deepEqual(heard, [`hold_lost ${PORCH} withdrawn`]);
		await settle();
		assert.strictEqual(calls.length, 0, 'no release for a hold the server ended');
		// another set's request runs the runner: the lost hold still isn't sent
		void client.set(BARN).watch();
		take('presence_watch').answer_all();
		await settle();
		assert.strictEqual(calls.length, 0, 'not held again on this connection');

		set_connection({});
		client.sync_connection();
		assert.isNull(porch.hold_lost, 'the loss lasted its connection');
		take('presence_hold').answer_all();
		await settle();
		assert.isTrue(porch.held, 'the server decides on the next connection');
		take('presence_watch').answer_all();
		await settle();
	});

	test('a hold call on the same connection asks again after a loss', async () => {
		const { client, take } = setup();
		const porch = client.set(PORCH);
		void porch.hold();
		take('presence_hold').answer_all();
		await settle();
		client.receive('presence_hold_lost', { set_id: PORCH, actor_id: ADA, reason: 'withdrawn' });
		// a consumer that hears the actor is shown again holds again
		void porch.hold();
		assert.isNull(porch.hold_lost);
		take('presence_hold').answer_all();
		await settle();
		assert.isTrue(porch.held);
	});

	test('a lost hold the next connection still may not hold is left out and denied', async () => {
		const { client, take, calls, set_connection } = setup();
		const porch = client.set(PORCH);
		void porch.hold();
		take('presence_hold').answer_all();
		await settle();
		client.receive('presence_hold_lost', { set_id: PORCH, actor_id: ADA, reason: 'withdrawn' });
		set_connection({});
		client.sync_connection();
		take('presence_hold').resolve(named([]));
		await settle();
		assert.isTrue(porch.hold_denied);
		assert.isFalse(porch.held);
		assert.strictEqual(calls.length, 0);
	});

	test("with `acting`, another actor's lost hold is not this client's", async () => {
		const { client, take } = setup({ acting: ADA });
		const porch = client.set(PORCH);
		void porch.hold();
		const call = take('presence_hold');
		assert.strictEqual(call.input.acting, ADA);
		call.answer_all();
		await settle();
		client.receive('presence_hold_lost', { set_id: PORCH, actor_id: BEA, reason: 'removed' });
		assert.isTrue(porch.held);
		client.receive('presence_hold_lost', { set_id: PORCH, actor_id: ADA, reason: 'removed' });
		assert.isFalse(porch.held);
	});

	test('a watch end heard while the watch is in flight ends it as the answer lands', async () => {
		const { client, take, calls, heard } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		const call = take('presence_watch');
		client.receive('presence_watch_ended', { set_id: PORCH, reason: 'access_ended' });
		call.answer_all();
		await settle();
		assert.isFalse(porch.watching);
		assert.isFalse(porch.want_watch);
		assert.strictEqual(porch.watch_ended, 'access_ended');
		assert.deepEqual(heard, [`watched ${PORCH}`, `watch_ended ${PORCH} access_ended`]);
		assert.strictEqual(calls.length, 0);
	});

	test('a hold loss heard while the hold is in flight ends it as the answer lands', async () => {
		const { client, take, calls } = setup();
		const porch = client.set(PORCH);
		void porch.hold();
		const call = take('presence_hold');
		client.receive('presence_hold_lost', { set_id: PORCH, actor_id: ADA, reason: 'removed' });
		call.answer_all();
		await settle();
		assert.isFalse(porch.held);
		assert.isTrue(porch.want_hold);
		assert.strictEqual(porch.hold_lost, 'removed');
		assert.strictEqual(calls.length, 0, 'not held again on this connection');
	});

	test('a watch end heard in flight is kept through a connection swap before its answer', async () => {
		const { client, take, calls, heard, set_connection } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		const call = take('presence_watch');
		client.receive('presence_watch_ended', { set_id: PORCH, reason: 'removed' });
		set_connection({});
		client.sync_connection();
		call.answer_all();
		await settle();
		assert.isFalse(porch.watching);
		assert.isFalse(porch.want_watch, 'the end is kept');
		assert.strictEqual(porch.watch_ended, 'removed');
		assert.deepEqual(heard, [`watch_ended ${PORCH} removed`]);
		assert.strictEqual(calls.length, 0, 'not watched again on the new connection');
	});

	test('a hold loss heard in flight goes with its connection when it is swapped before the answer', async () => {
		const { client, take, calls, set_connection } = setup();
		const porch = client.set(PORCH);
		void porch.hold();
		const call = take('presence_hold');
		client.receive('presence_hold_lost', { set_id: PORCH, actor_id: ADA, reason: 'withdrawn' });
		set_connection({});
		client.sync_connection();
		call.answer_all();
		await settle();
		assert.isFalse(porch.held, 'the old answer is dropped');
		assert.isNull(porch.hold_lost, 'the loss went with its connection');
		take('presence_hold').answer_all();
		await settle();
		assert.isTrue(porch.held, 'held once on the new connection');
		assert.strictEqual(calls.length, 0);
	});
});

describe('PresenceClient holds', () => {
	test('holds go before watches, and a set the hold leaves out is denied until asked again', async () => {
		const { client, take, calls, sent } = setup();
		const porch = client.set(PORCH);
		const barn = client.set(BARN);
		void porch.watch();
		take('presence_watch').answer_all();
		await settle();
		void barn.watch();
		void porch.hold();
		void barn.hold();
		take('presence_watch').answer_all();
		await settle();
		take('presence_hold').resolve(named([BARN]));
		await settle();
		assert.deepEqual(sent, [
			`presence_watch: ${PORCH}`,
			`presence_watch: ${BARN}`,
			`presence_hold: ${PORCH},${BARN}`
		]);
		assert.isTrue(barn.held);
		assert.isFalse(porch.held);
		assert.isTrue(porch.hold_denied);
		assert.strictEqual(calls.length, 0, 'not asked again on this connection');
		// asked again: the server said the actor is shown there now
		void porch.hold();
		take('presence_hold').answer_all();
		await settle();
		assert.isTrue(porch.held);
	});

	test('a release while the hold is in flight is owed the server', async () => {
		const { client, take, calls } = setup();
		const porch = client.set(PORCH);
		void porch.hold();
		const call = take('presence_hold');
		void porch.release();
		call.answer_all();
		await settle();
		assert.isFalse(porch.held);
		take('presence_release').answer_all();
		await settle();
		assert.strictEqual(calls.length, 0);
	});

	test('a hold refused otherwise keeps its error and waits out the backoff', async () => {
		const { client, take, timers } = setup();
		const porch = client.set(PORCH);
		void porch.hold();
		take('presence_hold').resolve({
			ok: false,
			error: jsonrpc_error_messages.internal_error('nope')
		});
		await settle();
		assert.isNotNull(porch.hold_error);
		assert.isFalse(porch.hold_denied);
		assert.strictEqual(timers.pending().length, 1);
		timers.fire_all();
		take('presence_hold').answer_all();
		await settle();
		assert.isTrue(porch.held);
		assert.isNull(porch.hold_error);
	});
});

describe('PresenceSetState seq', () => {
	test('events past the snapshot apply, those at or below it are stale', async () => {
		const { client, take } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').resolve(
			watched([PORCH], [{ set_id: PORCH, seq: 5, members: [{ actor_id: ADA }] }])
		);
		await settle();
		client.receive('presence_joined', joined(PORCH, 4, BEA));
		client.receive('presence_left', left(PORCH, 5, ADA));
		assert.deepEqual(porch.members, [{ actor_id: ADA }], 'both predate the snapshot');
		client.receive('presence_joined', joined(PORCH, 6, BEA));
		assert.deepEqual(porch.members, [{ actor_id: ADA }, { actor_id: BEA }]);
		client.receive('presence_left', left(PORCH, 7, ADA));
		assert.deepEqual(porch.members, [{ actor_id: BEA }]);
		client.receive('presence_joined', joined(PORCH, 7, ADA));
		assert.deepEqual(porch.members, [{ actor_id: BEA }], 'a repeat of a seq is stale');
		assert.strictEqual(porch.seq, 7);
		assert.isTrue(porch.is_present(BEA));
		assert.isFalse(porch.is_present(ADA));
	});

	test('events heard while the watch is in flight wait, then replay past its seq', async () => {
		const { client, take } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		const call = take('presence_watch');
		client.receive('presence_joined', joined(PORCH, 2, ADA));
		client.receive('presence_joined', joined(PORCH, 4, BEA));
		assert.deepEqual(porch.members, [], 'nothing shows before the snapshot');
		call.resolve(watched([PORCH], [{ set_id: PORCH, seq: 3, members: [{ actor_id: ADA }] }]));
		await settle();
		assert.deepEqual(porch.members, [{ actor_id: ADA }, { actor_id: BEA }]);
		assert.strictEqual(porch.seq, 4);
	});

	test('an event for a set neither watched nor being watched is dropped, not kept for a later snapshot', async () => {
		const { client, take } = setup();
		const porch = client.set(PORCH);
		client.receive('presence_joined', joined(PORCH, 9, BEA));
		void porch.watch();
		take('presence_watch').resolve(watched([PORCH]));
		await settle();
		assert.deepEqual(porch.members, []);
		assert.strictEqual(porch.seq, 0);
	});

	test('a set left out of the answer drops what waited for it', async () => {
		const { client, take, set_connection } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		const call = take('presence_watch');
		client.receive('presence_joined', joined(PORCH, 9, BEA));
		call.resolve(watched([]));
		await settle();
		set_connection({});
		client.sync_connection();
		take('presence_watch').resolve(watched([PORCH]));
		await settle();
		assert.deepEqual(porch.members, [], 'nothing replayed from before');
	});

	test('a person is one entry, whatever the server repeats', async () => {
		const { client, take } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').resolve(
			watched([PORCH], [{ set_id: PORCH, seq: 1, members: [{ actor_id: ADA }, { actor_id: BEA }] }])
		);
		await settle();
		client.receive('presence_joined', joined(PORCH, 2, ADA));
		assert.deepEqual(porch.members, [{ actor_id: BEA }, { actor_id: ADA }]);
	});

	test('a notification of another method, a malformed one, or an unknown set is dropped', async () => {
		const { client, take } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').answer_all();
		await settle();
		client.receive('room_member_joined', joined(PORCH, 1, ADA));
		client.receive('presence_joined', { set_id: PORCH, seq: 'one', member: { actor_id: ADA } });
		client.receive('presence_joined', joined('yard', 1, ADA));
		assert.deepEqual(porch.members, []);
		assert.strictEqual(client.sets.size, 1, 'no set made for an unknown one');
	});
});

describe('PresenceClient listeners and dispose', () => {
	test('a listener that throws is logged, and the others still hear', async () => {
		const errors: Array<unknown> = [];
		const log = { error: (...args: Array<unknown>) => errors.push(args) } as any;
		const { client, take, heard } = setup({ log });
		client.add_listener({
			watched: () => {
				throw new Error('boom');
			}
		});
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').answer_all();
		await settle();
		assert.deepEqual(heard, [`watched ${PORCH}`]);
		assert.strictEqual(errors.length, 1);
		assert.isTrue(porch.watching);
	});

	test('hears reads a set untracked and makes none', async () => {
		const { client, take } = setup();
		assert.isFalse(client.hears(PORCH));
		assert.strictEqual(client.sets.size, 0, 'no set made');
		void client.set(PORCH).watch();
		assert.isTrue(client.hears(PORCH), 'wanted, its watch on its way');
		take('presence_watch').resolve(watched([]));
		await settle();
		assert.isFalse(client.hears(PORCH), 'denied');
	});

	test('forget drops a set only when nothing is wanted, live, in flight, or owed', async () => {
		const { client, take } = setup();
		assert.isFalse(client.forget(PORCH), 'no such set');
		const porch = client.set(PORCH);
		void porch.watch();
		const call = take('presence_watch');
		void porch.unwatch();
		assert.isFalse(client.forget(PORCH), 'in flight');
		call.answer_all();
		await settle();
		// the owed unwatch went out at once; owed while another request runs
		take('presence_unwatch').answer_all();
		await settle();
		void porch.watch();
		take('presence_watch').answer_all();
		await settle();
		const barn = client.set(BARN);
		void barn.watch();
		const barn_call = take('presence_watch');
		void porch.unwatch();
		assert.isFalse(client.forget(PORCH), 'its unwatch owed');
		barn_call.answer_all();
		await settle();
		take('presence_unwatch').answer_all();
		await settle();
		void porch.hold();
		assert.isFalse(client.forget(PORCH), 'wanted');
		void porch.release();
		take('presence_hold').answer_all();
		await settle();
		take('presence_release').answer_all();
		await settle();
		assert.isTrue(client.forget(PORCH));
		assert.isFalse(client.sets.has(PORCH));
		assert.notStrictEqual(client.set(PORCH), porch, 'made afresh');
	});

	test("a listener's forget of a set later in the batch refuses, and its owed unwatch goes out", async () => {
		const { client, take, calls, set_connection } = setup();
		set_connection(null);
		client.sync_connection();
		const porch = client.set(PORCH);
		const barn = client.set(BARN);
		void porch.watch();
		void barn.watch();
		const forgot: Array<boolean> = [];
		client.add_listener({
			watched: (set) => {
				if (set.set_id === PORCH) forgot.push(client.forget(BARN));
			}
		});
		set_connection({});
		client.sync_connection();
		const call = take('presence_watch');
		assert.deepEqual(call.set_ids, [PORCH, BARN]);
		void barn.unwatch();
		call.answer_all();
		await settle();
		assert.deepEqual(forgot, [false], 'barn is still in flight as porch is applied');
		assert.strictEqual(client.set(BARN), barn, 'not orphaned');
		const unwatch = take('presence_unwatch');
		assert.deepEqual(unwatch.set_ids, [BARN]);
		unwatch.answer_all();
		await settle();
		assert.strictEqual(calls.length, 0);
		assert.isTrue(client.forget(BARN), 'once settled');
	});

	test('a set forgotten with its unwatch on the wire, made again, waits for its own snapshot', async () => {
		const { client, take, calls } = setup();
		const porch = client.set(PORCH);
		void porch.watch();
		take('presence_watch').answer_all();
		await settle();
		void porch.unwatch();
		const unwatch = take('presence_unwatch');
		assert.isTrue(client.forget(PORCH), 'an unwatch on the wire needs nothing of the set');
		const again = client.set(PORCH);
		assert.notStrictEqual(again, porch);
		void again.watch();
		client.receive('presence_joined', joined(PORCH, 9, ADA));
		assert.deepEqual(again.members, [], 'no watch of the new set is in flight yet');
		assert.strictEqual(calls.length, 0, 'the runner waits on the unwatch');
		unwatch.answer_all();
		await settle();
		take('presence_watch').resolve(watched([PORCH], [{ set_id: PORCH, seq: 1, members: [] }]));
		await settle();
		assert.strictEqual(again.seq, 1);
		assert.isTrue(again.watching);
		assert.deepEqual(again.members, []);
	});

	test('dispose unwatches and releases every set, then refuses further use', async () => {
		const { client, take, calls } = setup();
		const porch = client.set(PORCH);
		const barn = client.set(BARN);
		void porch.watch();
		void porch.hold();
		void barn.watch();
		take('presence_watch').answer_all();
		await settle();
		take('presence_hold').answer_all();
		await settle();
		take('presence_watch').answer_all();
		await settle();
		assert.isTrue(porch.held && porch.watching && barn.watching);
		const disposed = client.dispose();
		take('presence_unwatch').answer_all();
		await settle();
		take('presence_release').answer_all();
		await disposed;
		assert.deepEqual(
			[porch.watching, porch.held, barn.watching],
			[false, false, false],
			'nothing live'
		);
		void client.set(MILL).watch();
		await settle();
		assert.strictEqual(calls.length, 0);
	});
});
