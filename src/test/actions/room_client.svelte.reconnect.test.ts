/**
 * Tests for `RoomClient` across connections and lost seats: a seat lost to a
 * disconnect is rejoined naming it (`rejoin_of`), one the server moved,
 * evicted, or closed is not, a rejoin refused as moved ends as moved, one
 * refused `rate_limited` is retried after its `retry_after` (bounded), a
 * close and reopen seen at once still counts as a new connection, and an
 * answer that lands after its connection closed is dropped, and a seat lost or
 * a watch ended before the answer that took it ends as that answer lands,
 * even one landing after its connection closed (a rejoined seat so lost
 * heard as a refused rejoin).
 * Listeners hear
 * a rejoin as `seated` with `rejoined`, and a refused one as
 * `rejoin_refused`.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	ERROR_ROOM_NOT_FOUND,
	ERROR_ROOM_SEAT_MOVED,
	type RoomSeatLostReason
} from '#lib/actions/room_action_specs.ts';
import {
	ROOM_REJOIN_RATE_LIMITED_RETRIES_MAX,
	RoomClient,
	type RoomClientOptions,
	type RoomSeatEnded
} from '#lib/actions/room_client.svelte.ts';
import type { JsonrpcErrorObject } from '#lib/http/jsonrpc.ts';
import { jsonrpc_error_messages } from '#lib/http/jsonrpc_errors.ts';
import { create_fake_timers, settle } from '../fake_timers.ts';

import {
	create_fake_room_rpc,
	join_output,
	member,
	occupancy,
	refusal
} from './room_client_fakes.ts';

const ROOM = 'room_1';

const setup = async (options?: RoomClientOptions) => {
	const fake = create_fake_room_rpc();
	const client = new RoomClient(fake.rpc, options);
	client.sync_connection();
	const room = client.room(ROOM);
	const heard: Array<string> = [];
	const rejoined: Array<boolean> = [];
	const refused: Array<JsonrpcErrorObject> = [];
	/** The room as each `rejoin_refused` found it. */
	const refused_seen: Array<{
		error: JsonrpcErrorObject;
		want_seat: boolean;
		join_error: JsonrpcErrorObject | null;
		ended: RoomSeatEnded | null;
	}> = [];
	room.add_listener({
		seated: (seat, detail) => {
			heard.push(`seated ${seat.member_id}`);
			rejoined.push(detail.rejoined);
		},
		unseated: (_seat, reason) => heard.push(`unseated ${reason}`),
		rejoin_refused: (error) => {
			refused.push(error);
			refused_seen.push({
				error,
				want_seat: room.want_seat,
				join_error: room.join_error,
				ended: room.ended
			});
		}
	});
	const me = member();
	const joined = room.join();
	await settle();
	fake.take('room_join').resolve(join_output(ROOM, me.member_id, 3, [member(), me]));
	await joined;
	return { ...fake, client, room, heard, rejoined, refused, refused_seen, me };
};

/** A room with listeners but no seat yet, for the joins a test drives itself. */
const setup_unseated = () => {
	const fake = create_fake_room_rpc();
	const client = new RoomClient(fake.rpc);
	client.sync_connection();
	const room = client.room(ROOM);
	const rejoined: Array<boolean> = [];
	const refused: Array<JsonrpcErrorObject> = [];
	room.add_listener({
		seated: (_seat, detail) => rejoined.push(detail.rejoined),
		rejoin_refused: (error) => refused.push(error)
	});
	return { ...fake, client, room, rejoined, refused };
};

describe('room_seat_lost', () => {
	const reasons: Array<[reason: RoomSeatLostReason, moved_to: string | null]> = [
		['moved', 'room_2'],
		['removed', null],
		['access_ended', null],
		['room_closed', null]
	];

	test.each(reasons)('%s ends the seat, and no reconnect rejoins it', async (reason, moved_to) => {
		const ctx = await setup();
		ctx.client.receive('room_seat_lost', {
			room_id: ROOM,
			member_id: ctx.me.member_id,
			reason,
			moved_to
		});
		assert.isNull(ctx.room.seat);
		assert.strictEqual(ctx.room.seat_status, 'idle');
		assert.deepEqual(ctx.room.ended, { reason, moved_to });
		assert.deepEqual(ctx.room.members, []);
		assert.strictEqual(ctx.heard.at(-1), `unseated ${reason}`);
		assert.deepEqual(ctx.refused, [], 'a seat the server ended is no refused rejoin');

		ctx.set_connection(null);
		ctx.client.sync_connection();
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		assert.strictEqual(ctx.calls.length, 0);
	});

	test('a seat lost for another member id is not this seat', async () => {
		const ctx = await setup();
		ctx.client.receive('room_seat_lost', {
			room_id: ROOM,
			member_id: member().member_id,
			reason: 'moved',
			moved_to: 'room_2'
		});
		assert.strictEqual(ctx.room.seat?.member_id, ctx.me.member_id);
	});
});

describe('a loss told before its answer', () => {
	test('a seat lost before its join answer ends as the answer lands', async () => {
		const ctx = setup_unseated();
		const heard: Array<string> = [];
		ctx.room.add_listener({
			seated: (seat) => heard.push(`seated ${seat.member_id}`),
			unseated: (_seat, reason) => heard.push(`unseated ${reason}`)
		});
		const me = member();
		const joined = ctx.room.join();
		await settle();
		const call = ctx.take('room_join');
		// another tab's join moved the seat before this one's answer arrived
		ctx.client.receive('room_seat_lost', {
			room_id: ROOM,
			member_id: me.member_id,
			reason: 'moved',
			moved_to: 'room_2'
		});
		call.resolve(join_output(ROOM, me.member_id, 3, [member(), me]));
		const result = await joined;
		assert.ok(result.ok, 'the join itself succeeded');
		assert.isNull(ctx.room.seat);
		assert.isFalse(ctx.room.want_seat);
		assert.strictEqual(ctx.room.seat_status, 'idle');
		assert.deepEqual(ctx.room.ended, { reason: 'moved', moved_to: 'room_2' });
		assert.deepEqual(heard, [`seated ${me.member_id}`, 'unseated moved']);
		ctx.set_connection(null);
		ctx.client.sync_connection();
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		assert.strictEqual(ctx.calls.length, 0, 'a moved seat is never rejoined');
	});

	test("a seat lost before the answer, for another member id, isn't the seat taken", async () => {
		const ctx = setup_unseated();
		const me = member();
		const joined = ctx.room.join();
		await settle();
		const call = ctx.take('room_join');
		ctx.client.receive('room_seat_lost', {
			room_id: ROOM,
			member_id: member().member_id,
			reason: 'removed',
			moved_to: null
		});
		call.resolve(join_output(ROOM, me.member_id, 3, [me]));
		await joined;
		assert.strictEqual(ctx.room.seat?.member_id, me.member_id);
		assert.isNull(ctx.room.ended);
	});

	test('a seat lost before an answer that lands after a disconnect is not rejoined', async () => {
		const ctx = setup_unseated();
		const me = member();
		const joined = ctx.room.join();
		await settle();
		const call = ctx.take('room_join');
		ctx.client.receive('room_seat_lost', {
			room_id: ROOM,
			member_id: me.member_id,
			reason: 'access_ended',
			moved_to: null
		});
		ctx.set_connection(null);
		ctx.client.sync_connection();
		call.resolve(join_output(ROOM, me.member_id, 3, [me]));
		const result = await joined;
		assert.ok(!result.ok);
		assert.strictEqual((result.error.data as { reason: string }).reason, ERROR_ROOM_NOT_FOUND);
		assert.strictEqual(ctx.room.join_error, result.error);
		assert.isFalse(ctx.room.want_seat);
		assert.isNull(ctx.room.rejoin_of);
		assert.deepEqual(ctx.room.ended, { reason: 'access_ended', moved_to: null });
		assert.deepEqual(ctx.refused, [], 'a fresh join is answered by its join alone');
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		assert.strictEqual(ctx.calls.length, 0, 'a seat the server ended is never rejoined');
	});

	test('a rejoined seat lost before an answer that lands after a disconnect is a refused rejoin', async () => {
		const ctx = await setup();
		ctx.set_connection(null);
		ctx.client.sync_connection();
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		const call = ctx.take('room_join');
		assert.strictEqual(call.input.rejoin_of, ctx.me.member_id);
		const again = member();
		ctx.client.receive('room_seat_lost', {
			room_id: ROOM,
			member_id: again.member_id,
			reason: 'moved',
			moved_to: 'room_2'
		});
		ctx.set_connection(null);
		ctx.client.sync_connection();
		call.resolve(join_output(ROOM, again.member_id, 1, [again]));
		await settle();
		assert.isFalse(ctx.room.want_seat);
		assert.isNull(ctx.room.rejoin_of);
		assert.deepEqual(ctx.room.ended, { reason: 'moved', moved_to: 'room_2' });
		assert.strictEqual(ctx.refused.length, 1, 'listeners hear the seat given up');
		assert.strictEqual((ctx.refused[0]!.data as { reason: string }).reason, ERROR_ROOM_SEAT_MOVED);
		assert.strictEqual(ctx.room.join_error, ctx.refused[0]);
		assert.strictEqual(ctx.heard.at(-1), 'unseated disconnected', 'never heard as seated');
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		assert.strictEqual(ctx.calls.length, 0, 'a seat the server ended is never rejoined');
	});

	test('events live before a seat moved are not replayed on a room made again', async () => {
		const ctx = await setup();
		const watched = ctx.room.watch();
		await settle();
		const late = member();
		ctx.client.receive('room_member_joined', { room_id: ROOM, seq: 7, member: late });
		ctx.client.receive('room_seat_lost', {
			room_id: ROOM,
			member_id: ctx.me.member_id,
			reason: 'moved',
			moved_to: 'room_2'
		});
		ctx.take('room_watch').resolve(occupancy(ROOM, 0, []));
		await watched;
		assert.deepStrictEqual(ctx.room.members, []);
		const next = member();
		ctx.client.receive('room_member_joined', { room_id: ROOM, seq: 1, member: next });
		assert.deepStrictEqual(ctx.room.members, [next]);
	});

	test('events live before a seat left and then moved are not replayed on a room made again', async () => {
		const ctx = await setup();
		const watched = ctx.room.watch();
		await settle();
		const call = ctx.take('room_watch');
		ctx.client.receive('room_member_joined', { room_id: ROOM, seq: 7, member: member() });
		const left = ctx.room.leave();
		ctx.client.receive('room_seat_lost', {
			room_id: ROOM,
			member_id: ctx.me.member_id,
			reason: 'moved',
			moved_to: 'room_2'
		});
		call.resolve(occupancy(ROOM, 0, []));
		await settle();
		ctx.take('room_leave').resolve({ ok: true, value: { left: false } });
		await Promise.all([watched, left]);
		assert.deepStrictEqual(ctx.room.members, []);
		const next = member();
		ctx.client.receive('room_member_joined', { room_id: ROOM, seq: 1, member: next });
		assert.deepStrictEqual(ctx.room.members, [next]);
	});

	for (const leaves of [false, true]) {
		test(`a seat ${leaves ? 'left and then ' : ''}moved after the watch was admitted keeps the events past its snapshot`, async () => {
			const ctx = await setup();
			const watched = ctx.room.watch();
			await settle();
			const call = ctx.take('room_watch');
			const other = member();
			const late = member();
			ctx.client.receive('room_member_joined', { room_id: ROOM, seq: 7, member: late });
			if (leaves) void ctx.room.leave();
			// its own leaving, heard through the watch
			ctx.client.receive('room_member_left', {
				room_id: ROOM,
				seq: 8,
				member_id: ctx.me.member_id
			});
			ctx.client.receive('room_seat_lost', {
				room_id: ROOM,
				member_id: ctx.me.member_id,
				reason: 'moved',
				moved_to: 'room_2'
			});
			call.resolve(occupancy(ROOM, 6, [other, ctx.me]));
			await settle();
			if (leaves) ctx.take('room_leave').resolve({ ok: true, value: { left: false } });
			await watched;
			assert.deepStrictEqual(ctx.room.members, [other, late]);
		});
	}

	test('a watch ended before its answer while seated keeps the seat and its members', async () => {
		const ctx = setup_unseated();
		const me = member();
		const other = member();
		const joined = ctx.room.join();
		await settle();
		ctx.take('room_join').resolve(join_output(ROOM, me.member_id, 3, [other, me]));
		await joined;
		const watched = ctx.room.watch();
		await settle();
		const call = ctx.take('room_watch');
		ctx.client.receive('room_watch_ended', { room_id: ROOM, reason: 'removed' });
		call.resolve(occupancy(ROOM, 3, [other, me]));
		await watched;
		assert.isFalse(ctx.room.watching);
		assert.strictEqual(ctx.room.watch_ended, 'removed');
		assert.strictEqual(ctx.room.seat?.member_id, me.member_id);
		assert.deepEqual(ctx.room.members, [other, me]);
	});

	test('a watch ended before its answer ends as the answer lands', async () => {
		const ctx = setup_unseated();
		const watched = ctx.room.watch();
		await settle();
		const call = ctx.take('room_watch');
		ctx.client.receive('room_watch_ended', { room_id: ROOM, reason: 'access_ended' });
		call.resolve(occupancy(ROOM, 2, [member()]));
		await watched;
		assert.isFalse(ctx.room.watching);
		assert.isFalse(ctx.room.want_watch);
		assert.strictEqual(ctx.room.watch_ended, 'access_ended');
		assert.deepEqual(ctx.room.members, []);
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		assert.strictEqual(ctx.calls.length, 0, 'an ended watch is never taken again');
	});

	test('a watch ended before an answer that lands after a disconnect is not taken again', async () => {
		const ctx = setup_unseated();
		const watched = ctx.room.watch();
		await settle();
		const call = ctx.take('room_watch');
		ctx.client.receive('room_watch_ended', { room_id: ROOM, reason: 'access_ended' });
		ctx.set_connection(null);
		ctx.client.sync_connection();
		call.resolve(occupancy(ROOM, 2, [member()]));
		await watched;
		assert.isFalse(ctx.room.watching);
		assert.isFalse(ctx.room.want_watch);
		assert.strictEqual(ctx.room.watch_ended, 'access_ended');
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		assert.strictEqual(ctx.calls.length, 0, 'an ended watch is never taken again');
	});
});

describe('disconnect', () => {
	test('a seat lost to a disconnect is rejoined on the next connection, naming it', async () => {
		const ctx = await setup();
		ctx.set_connection(null);
		ctx.client.sync_connection();
		assert.isNull(ctx.room.seat);
		assert.strictEqual(ctx.room.seat_status, 'rejoining');
		assert.strictEqual(ctx.room.rejoin_of, ctx.me.member_id);
		assert.deepEqual(ctx.room.members, []);
		assert.strictEqual(ctx.heard.at(-1), 'unseated disconnected');
		await settle();
		assert.strictEqual(ctx.calls.length, 0, 'nothing is sent while down');

		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		const call = ctx.take('room_join');
		assert.strictEqual(call.input.rejoin_of, ctx.me.member_id);
		const again = member();
		call.resolve(join_output(ROOM, again.member_id, 1, [again]));
		await settle();
		assert.strictEqual(ctx.client.room(ROOM).seat?.member_id, again.member_id);
		assert.strictEqual(ctx.room.seat_status, 'joined');
		assert.isNull(ctx.room.rejoin_of);
		assert.strictEqual(ctx.heard.at(-1), `seated ${again.member_id}`);
		assert.deepEqual(ctx.rejoined, [false, true], 'the first seat fresh, the second a rejoin');
		assert.deepEqual(ctx.refused, []);
	});

	test('a rejoin refused gives the seat up, and listeners hear it once with the error', async () => {
		const ctx = await setup();
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		const refused = refusal('room_full');
		ctx.take('room_join').resolve(refused);
		await settle();
		assert.strictEqual(ctx.room.seat_status, 'idle');
		assert.isNull(ctx.room.ended);
		assert.strictEqual(ctx.room.join_error, refused.error);
		assert.deepEqual(ctx.refused, [refused.error]);
		assert.deepEqual(
			ctx.refused_seen,
			[{ error: refused.error, want_seat: false, join_error: refused.error, ended: null }],
			'the room is settled before its listeners hear'
		);
		assert.strictEqual(ctx.heard.at(-1), 'unseated disconnected', 'no second unseated');

		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		assert.strictEqual(ctx.calls.length, 0);
		assert.strictEqual(ctx.refused.length, 1);
	});

	test('a join after a leave while down is fresh: its refusal is no refused rejoin', async () => {
		const ctx = await setup();
		ctx.set_connection(null);
		ctx.client.sync_connection();
		await ctx.room.leave();
		const joined = ctx.room.join();
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		const call = ctx.take('room_join');
		assert.isUndefined(call.input.rejoin_of);
		call.resolve(refusal('room_full'));
		assert.ok(!(await joined).ok);
		assert.deepEqual(ctx.refused, []);

		const again = ctx.room.join();
		await settle();
		const m = member();
		ctx.take('room_join').resolve(join_output(ROOM, m.member_id, 2, [m]));
		assert.ok((await again).ok);
		assert.deepEqual(ctx.rejoined, [false, false], 'neither later seat is a rejoin');
	});

	test('a join waiting on a refused rejoin answers the refusal, and listeners hear it', async () => {
		const ctx = await setup();
		ctx.set_connection({});
		ctx.client.sync_connection();
		const joined = ctx.room.join();
		await settle();
		const refused = refusal('room_full');
		ctx.take('room_join').resolve(refused);
		const result = await joined;
		assert.ok(!result.ok);
		assert.strictEqual(result.error, refused.error);
		assert.deepEqual(ctx.refused, [refused.error]);
	});

	test('a join made by a rejoin_refused listener has its own answer', async () => {
		const ctx = await setup();
		let again: ReturnType<typeof ctx.room.join> | undefined;
		ctx.room.add_listener({
			rejoin_refused: () => {
				again = ctx.room.join();
			}
		});
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		ctx.take('room_join').resolve(refusal(ERROR_ROOM_NOT_FOUND));
		await settle();
		const me = member();
		ctx.take('room_join').resolve(join_output(ROOM, me.member_id, 1, [me]));
		const result = await again;
		assert.ok(result?.ok);
		assert.strictEqual(result.value.member_id, me.member_id);
	});

	test('a join made by a rejoin_refused listener has its own answer when the refused rejoin’s connection closed', async () => {
		const ctx = await setup();
		let again: ReturnType<typeof ctx.room.join> | undefined;
		ctx.room.add_listener({
			rejoin_refused: () => {
				again = ctx.room.join();
			}
		});
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		const call = ctx.take('room_join');
		const lost = member();
		ctx.client.receive('room_seat_lost', {
			room_id: ROOM,
			member_id: lost.member_id,
			reason: 'moved',
			moved_to: 'room_2'
		});
		ctx.set_connection({});
		call.resolve(join_output(ROOM, lost.member_id, 1, [lost]));
		await settle();
		const me = member();
		const next = ctx.take('room_join');
		assert.isUndefined(next.input.rejoin_of);
		next.resolve(join_output(ROOM, me.member_id, 1, [me]));
		const result = await again;
		assert.ok(result?.ok);
		assert.strictEqual(result.value.member_id, me.member_id);
	});

	test('a fresh join refused is the join’s answer, not a refused rejoin', async () => {
		const ctx = setup_unseated();
		const joined = ctx.room.join();
		await settle();
		ctx.take('room_join').resolve(refusal('room_full'));
		const result = await joined;
		assert.ok(!result.ok);
		assert.deepEqual(ctx.refused, []);
	});

	test('a fresh join rejoined after its connection closed is not heard as a rejoin', async () => {
		const ctx = setup_unseated();
		const joined = ctx.room.join();
		await settle();
		const call = ctx.take('room_join');
		ctx.set_connection({});
		const me = member();
		call.resolve(join_output(ROOM, me.member_id, 1, [me]));
		await settle();
		const again = member();
		ctx.take('room_join').resolve(join_output(ROOM, again.member_id, 2, [again]));
		assert.ok((await joined).ok);
		assert.deepEqual(ctx.rejoined, [false], 'its listeners never heard the first seat');
	});

	test('a fresh join whose rejoin is refused is answered by the join alone', async () => {
		const ctx = setup_unseated();
		const joined = ctx.room.join();
		await settle();
		const call = ctx.take('room_join');
		ctx.set_connection({});
		const me = member();
		call.resolve(join_output(ROOM, me.member_id, 1, [me]));
		await settle();
		ctx.take('room_join').resolve(refusal('room_full'));
		const result = await joined;
		assert.ok(!result.ok);
		assert.deepEqual(ctx.refused, []);
	});

	test('a rejoin refused as moved ends as moved and is not retried', async () => {
		const ctx = await setup();
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		ctx.take('room_join').resolve(refusal(ERROR_ROOM_SEAT_MOVED));
		await settle();
		assert.strictEqual(ctx.room.seat_status, 'idle');
		assert.deepEqual(ctx.room.ended, { reason: 'moved', moved_to: null });
		assert.ok(ctx.room.join_error);
		assert.isNull(ctx.room.rejoin_of);
		assert.deepEqual(ctx.refused, [ctx.room.join_error]);
		const [seen] = ctx.refused_seen;
		assert.ok(seen);
		assert.isFalse(seen.want_seat);
		assert.strictEqual(seen.join_error, seen.error);
		assert.deepEqual(seen.ended, { reason: 'moved', moved_to: null });

		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		assert.strictEqual(ctx.calls.length, 0);
	});

	test('a close and reopen seen at once is still a new connection', async () => {
		const ctx = await setup();
		ctx.set_connection({}); // never seen as `null`
		ctx.client.sync_connection();
		assert.strictEqual(ctx.heard.at(-1), 'unseated disconnected');
		await settle();
		assert.strictEqual(ctx.take('room_join').input.rejoin_of, ctx.me.member_id);
	});

	test('a request notices the new connection without a sync', async () => {
		const ctx = await setup();
		ctx.set_connection({});
		// a notification on the new connection runs the sync on its own
		ctx.client.receive('room_member_joined', { room_id: ROOM, seq: 9, member: member() });
		assert.isNull(ctx.room.seat);
		await settle();
		assert.strictEqual(ctx.take('room_join').input.rejoin_of, ctx.me.member_id);
	});

	test('a join after a close not yet seen waits for the rejoin, never answering a null seat', async () => {
		const ctx = await setup();
		ctx.set_connection(null);
		const joined = ctx.room.join({ state: 'muted' });
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		const call = ctx.take('room_join');
		assert.strictEqual(call.input.rejoin_of, ctx.me.member_id);
		assert.strictEqual(call.input.state, 'muted');
		const next = member();
		call.resolve(join_output(ROOM, next.member_id, 1, [next]));
		const result = await joined;
		assert.ok(result.ok);
		assert.strictEqual(result.value.member_id, next.member_id);
	});

	for (const [name, connection] of [
		['down', null],
		['open again', {}]
	] as const) {
		test(`a join whose sync has a listener dispose the client is refused, the socket ${name}`, async () => {
			const ctx = await setup();
			ctx.room.add_listener({ unseated: () => void ctx.client.dispose() });
			ctx.set_connection(connection);
			let result: Awaited<ReturnType<typeof ctx.room.join>> | undefined;
			void ctx.room.join().then((r) => (result = r));
			await settle();
			assert.strictEqual(ctx.calls.length, 0);
			assert.ok(result, 'the join settled');
			assert.isFalse(result.ok);
			assert.isFalse(ctx.room.want_seat);
		});
	}

	test('a join answered after its connection closed is rejoined, not applied', async () => {
		const fake = create_fake_room_rpc();
		const client = new RoomClient(fake.rpc);
		client.sync_connection();
		const room = client.room(ROOM);
		const joined = room.join();
		await settle();
		const call = fake.take('room_join');
		fake.set_connection({});
		const me = member();
		call.resolve(join_output(ROOM, me.member_id, 1, [me]));
		await settle();
		assert.isNull(room.seat);
		const rejoin = fake.take('room_join');
		assert.strictEqual(rejoin.input.rejoin_of, me.member_id);
		const again = member();
		rejoin.resolve(join_output(ROOM, again.member_id, 2, [again]));
		const result = await joined;
		assert.ok(result.ok);
		assert.strictEqual(result.value.member_id, again.member_id);
	});

	test('a join made while down waits for the connection', async () => {
		const fake = create_fake_room_rpc();
		fake.set_connection(null);
		const client = new RoomClient(fake.rpc);
		client.sync_connection();
		const room = client.room(ROOM);
		const joined = room.join();
		await settle();
		assert.strictEqual(fake.calls.length, 0);
		assert.strictEqual(room.seat_status, 'joining');
		fake.set_connection({});
		client.sync_connection();
		await settle();
		const me = member();
		fake.take('room_join').resolve(join_output(ROOM, me.member_id, 1, [me]));
		assert.ok((await joined).ok);
	});

	test('a leave while down drops the rejoin and sends nothing', async () => {
		const ctx = await setup();
		ctx.set_connection(null);
		ctx.client.sync_connection();
		await ctx.room.leave();
		assert.strictEqual(ctx.room.seat_status, 'idle');
		assert.isNull(ctx.room.rejoin_of);
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		assert.strictEqual(ctx.calls.length, 0);
		assert.deepEqual(ctx.refused, []);
	});

	test('a watch lost to a disconnect is taken again', async () => {
		const fake = create_fake_room_rpc();
		const client = new RoomClient(fake.rpc);
		client.sync_connection();
		const room = client.room(ROOM);
		void room.watch();
		await settle();
		fake.take('room_watch').resolve(occupancy(ROOM, 4, [member()]));
		await settle();
		fake.set_connection({});
		client.sync_connection();
		assert.isFalse(room.watching);
		assert.deepEqual(room.members, []);
		await settle();
		const a = member();
		fake.take('room_watch').resolve(occupancy(ROOM, 1, [a]));
		await settle();
		// the room was made anew: its seq starts over, and the snapshot applies
		assert.deepEqual(room.members, [a]);
	});
});

describe('a rejoin refused rate_limited', () => {
	const rate_limited = (retry_after?: number) => ({
		ok: false as const,
		error: jsonrpc_error_messages.rate_limited(
			'rate limited',
			retry_after === undefined ? undefined : { retry_after }
		)
	});

	/** Seated, then the connection changed: the first rejoin is in flight. */
	const setup_rejoin = async () => {
		const timers = create_fake_timers();
		const ctx = await setup({
			set_timeout: timers.set_timeout,
			clear_timeout: timers.clear_timeout
		});
		ctx.set_connection({});
		ctx.client.sync_connection();
		await settle();
		return { ...ctx, timers };
	};

	test('is retried after retry_after, still naming the seat', async () => {
		const ctx = await setup_rejoin();
		ctx.take('room_join').resolve(rate_limited(2));
		await settle();
		assert.deepEqual(ctx.timers.pending(), [2000]);
		assert.strictEqual(ctx.calls.length, 0, 'nothing until the wait is over');
		assert.strictEqual(ctx.room.seat_status, 'rejoining');
		assert.strictEqual(ctx.room.rejoin_of, ctx.me.member_id);
		assert.ok(ctx.room.join_error);

		ctx.timers.fire_all();
		await settle();
		const retry = ctx.take('room_join');
		assert.strictEqual(retry.input.rejoin_of, ctx.me.member_id);
		const again = member();
		retry.resolve(join_output(ROOM, again.member_id, 1, [again]));
		await settle();
		assert.strictEqual(ctx.room.seat?.member_id, again.member_id);
		assert.isNull(ctx.room.join_error);
		assert.deepEqual(ctx.rejoined, [false, true]);
		assert.deepEqual(ctx.refused, []);
	});

	test('a refusal without retry_after waits a second', async () => {
		const ctx = await setup_rejoin();
		ctx.take('room_join').resolve(rate_limited());
		await settle();
		assert.deepEqual(ctx.timers.pending(), [1000]);
	});

	test('gives up after the bounded retries', async () => {
		const ctx = await setup_rejoin();
		for (let i = 0; i < ROOM_REJOIN_RATE_LIMITED_RETRIES_MAX; i++) {
			ctx.take('room_join').resolve(rate_limited(1));
			await settle();
			assert.strictEqual(ctx.timers.pending().length, 1);
			assert.deepEqual(ctx.refused, [], 'a retry is no refusal yet');
			ctx.timers.fire_all();
			await settle();
		}
		const last = rate_limited(1);
		ctx.take('room_join').resolve(last);
		await settle();
		assert.deepEqual(ctx.refused, [last.error]);
		assert.deepEqual(ctx.timers.pending(), []);
		assert.strictEqual(ctx.room.seat_status, 'idle');
		assert.isNull(ctx.room.rejoin_of);
		assert.ok(ctx.room.join_error);
		assert.strictEqual(ctx.calls.length, 0);
	});

	test('a new connection rejoins at once, its wait dropped', async () => {
		const ctx = await setup_rejoin();
		ctx.take('room_join').resolve(rate_limited(30));
		await settle();
		ctx.set_connection({});
		ctx.client.sync_connection();
		assert.deepEqual(ctx.timers.pending(), []);
		await settle();
		assert.strictEqual(ctx.take('room_join').input.rejoin_of, ctx.me.member_id);
	});

	test('a new connection starts the retries afresh', async () => {
		const ctx = await setup_rejoin();
		for (let i = 0; i < ROOM_REJOIN_RATE_LIMITED_RETRIES_MAX; i++) {
			ctx.take('room_join').resolve(rate_limited(1));
			await settle();
			ctx.timers.fire_all();
			await settle();
		}
		// the retries are spent, the last one in flight as the socket reopens
		const spent = ctx.take('room_join');
		ctx.set_connection({});
		ctx.client.sync_connection();
		spent.resolve(rate_limited(1));
		await settle();
		ctx.take('room_join').resolve(rate_limited(1));
		await settle();
		assert.deepEqual(ctx.timers.pending(), [1000]);
		assert.strictEqual(ctx.room.seat_status, 'rejoining');
	});

	test('a leave during the wait drops it', async () => {
		const ctx = await setup_rejoin();
		ctx.take('room_join').resolve(rate_limited(30));
		await settle();
		await ctx.room.leave();
		assert.deepEqual(ctx.timers.pending(), []);
		assert.strictEqual(ctx.room.seat_status, 'idle');
	});

	test('a first join refused rate_limited is the caller’s, not retried', async () => {
		const timers = create_fake_timers();
		const fake = create_fake_room_rpc();
		const client = new RoomClient(fake.rpc, {
			set_timeout: timers.set_timeout,
			clear_timeout: timers.clear_timeout
		});
		const joined = client.room(ROOM).join();
		await settle();
		fake.take('room_join').resolve(rate_limited(2));
		const result = await joined;
		assert.ok(!result.ok);
		assert.deepEqual(timers.pending(), []);
	});
});

describe('answers after the connection changed', () => {
	test('a state set answered after the connection changed is dropped', async () => {
		const ctx = await setup();
		await settle();
		void ctx.room.set_state('a');
		await settle();
		const call = ctx.take('room_state_set');
		ctx.set_connection({});
		ctx.client.sync_connection();
		call.resolve(refusal('room_state_too_large'));
		await settle();
		assert.isNull(ctx.room.join_error, 'the refusal was for a seat that is gone');
		const rejoin = ctx.take('room_join');
		assert.strictEqual(rejoin.input.state, 'a', 'the state rides the rejoin');
	});
});

describe('send across connections', () => {
	test('a send after the connection changed is refused, not sent on the stale seat', async () => {
		const ctx = await setup();
		ctx.set_connection({});
		const result = await ctx.room.send(null, 'p');
		assert.ok(!result.ok);
		assert.isFalse(ctx.calls.some((c) => c.method === 'room_send'));
	});
});
