import '../assert_dev_env.ts';

/**
 * Cross-process **rooms** suite — the WebSocket-only room verbs
 * (`create_room_actions`) and the notifications their registry fans out, held
 * to one wire on both spines.
 *
 * Runs against a backend mounting the room verbs on `ws_path` over a
 * registry with the test room authorizer (`create_test_room_authorize`, the
 * twin of the Rust stub's `TestRoomAuthorize`: the room id's prefix picks the
 * rule, and a `gate:<name>:<rest>` id parks it until `_testing_room_gate`
 * releases it), join and watch taking a session only, the room limiter at its
 * defaults, and joins answering the test ICE env (`test_room_ice.ts`, the twin
 * of the stub's `TEST_ROOM_ICE_*`) — what `capabilities.rooms` declares. Each case names fresh rooms, so no case reads another's; the
 * per-test `_testing_reset` drops every room besides.
 *
 * Pinned: join, leave, send, state, and watch round trips, with each event's
 * shape and its room's `seq` in order; the join's `extra`, the ICE servers with
 * a TURN credential per seat, checked against this side's `turn_credential`; an
 * event never reaches the seat that caused it; the refusals' codes and reasons
 * (`room_not_found` for a denial and a missing room alike, the invalid room id
 * as the input schema's reasonless refusal, `room_not_joined`,
 * `room_member_not_found`, the payload and state bounds, `room_full`,
 * `room_watch_limit`, and `method_not_found` over HTTP); the `admin:` rule's
 * grant read live, a revoke denying the same socket's next join; one seat per
 * actor, the newest admitted winning, in another room or the same one, from
 * either socket, the room hearing the old seat leave before the new one joins,
 * the displaced seat told `room_seat_lost` with `moved_to`; a move within a
 * full room admitted, the seat it moves freeing its place, and a join refused
 * as full moving nothing; the rejoin tombstone (`room_seat_moved` for a moved
 * seat, and for one its disconnect released once its actor sat elsewhere,
 * whether or not a rejoin took it back meanwhile; a released seat, or one a
 * rejoin took from a socket whose close wasn't yet seen, seated again until
 * then, and an unknown one joining fresh); a
 * member watching its own room hearing its own join and state, never its own
 * message; an emptied room deleted, its `seq` starting again at zero, a
 * watched one kept; eviction through `_testing_room_evict`, a table of its
 * targets over one layout, each socket's events in that room checked whole:
 * seats and watches alike, a scope's and no other's, an actor-in-room target
 * that room's alone, told `access_ended`, a room target told `room_closed`;
 * why a seat or watch ended told only to the connection that lost it,
 * `room_member_left` carrying no reason, a move's `moved_to` included; a
 * closed socket's seat leaving; the per-connection limiter's `rate_limited`,
 * charged by escaped bytes, with a watch and a leave still answered past the
 * byte budget; an API token socket refused a join and a watch
 * (`credential_type_required`) while a leave and an unwatch still answer.
 *
 * In flight, through the gate: an eviction landing while a join is parked
 * (an actor's, an actor-in-room's, or a scope's, which marks the join its
 * verdict's scope then refuses) counted `pending` and answering the join
 * `room_not_found`, no one hearing it join; a leave on the same socket
 * refusing its parked join as `room_join_superseded`; the newest admitted join
 * winning, so a parked join admitted after a newer one moves the newer seat;
 * a socket closing while its join is parked seating no one.
 *
 * `RoomClient` over a real socket (`create_room_rpc` over the harness client,
 * notifications delivered through `receive` in arrival order, ahead of the
 * answer that follows them, and `sync_connection` called by hand): a seat lost
 * to a disconnect rejoined on the next connection under a new id, heard
 * `seated` with `rejoined`, the room hearing the old seat leave and the new one
 * join; a rejoin refused as moved giving the seat up (`rejoin_refused`,
 * `room_seat_moved`, `ended` moved); a parked join admitted after a newer one
 * standing while the newer client's seat ends as moved. A seat lost before
 * its join answer reaches the client is `RoomClient`'s own unit tests': no
 * gate can make a server send the loss first. An absence, and an exact list of
 * a socket's events, is checked
 * only after a round trip on that socket, since a connection's frames arrive
 * in order. Error messages are not compared — codes and `data.reason` are
 * the contract. The room verbs' action-manifest entries (`transport: 'ws'`) are
 * the manifest parity gate's.
 *
 * Gated on `capabilities.ws` and `capabilities.rooms`. A backend declaring
 * `rooms` declares `_testing_room_evict` and `_testing_room_gate` too, which
 * the eviction and in-flight cases drive and `describe_spine_cross_suites`
 * requires. Cross-process only.
 *
 * @module
 */

import { assert, describe } from 'vitest';

import {
	RoomClient,
	create_room_rpc,
	type RoomListener,
	type RoomRpcSocket
} from '../../actions/room_client.svelte.ts';
import {
	DEFAULT_ROOM_MAX_PAYLOAD_BYTES,
	DEFAULT_ROOM_MAX_STATE_BYTES,
	DEFAULT_ROOM_MAX_WATCHES_PER_CONNECTION,
	ERROR_ROOM_FULL,
	ERROR_ROOM_JOIN_SUPERSEDED,
	ERROR_ROOM_MEMBER_NOT_FOUND,
	ERROR_ROOM_NOT_FOUND,
	ERROR_ROOM_NOT_JOINED,
	ERROR_ROOM_PAYLOAD_TOO_LARGE,
	ERROR_ROOM_SEAT_MOVED,
	ERROR_ROOM_STATE_TOO_LARGE,
	ERROR_ROOM_WATCH_LIMIT,
	all_room_action_specs,
	type RoomJoinOutput,
	type RoomOccupancy
} from '../../actions/room_action_specs.ts';
import { TurnSecret, turn_credential } from '../../actions/room_ice.ts';
import { ROLE_ADMIN } from '../../auth/role_schema.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '../../http/error_schemas.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '../../http/jsonrpc_errors.ts';
import { create_admitted_ws_transport } from '../transports/ws_transport.ts';
import { rpc_call, rpc_call_non_browser } from '../rpc_helpers.ts';
import {
	is_notification_with,
	is_response_for,
	type JsonrpcErrorResponseFrame,
	type JsonrpcNotificationFrame,
	type WsClient
} from '../transports/ws_client.ts';
import { type BackendCapabilities, requires, test_if } from './capabilities.ts';
import { create_active_role_grant } from './role_grant_cross_helpers.ts';
import type { SetupTest, TestFixture } from './setup.ts';
import type { TestAccount } from '../test_app.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';
import {
	TEST_ROOM_ICE_SECRET,
	TEST_ROOM_ICE_STUN_URL,
	TEST_ROOM_ICE_TTL_SECONDS,
	TEST_ROOM_ICE_TURN_URLS
} from './test_room_ice.ts';
import { open_session_ws, type WsEndpointTarget, type WsSessionAccount } from './ws_endpoint.ts';

/** Bound on every wait a broken case could otherwise turn into a hang. */
const WAIT_MS = 5000;

/** Configuration for `describe_rooms_ws_cross_tests`. */
export interface RoomsWsCrossTestOptions extends WsEndpointTarget {
	/** Per-test fixture producer (`default_cross_process_setup(handle)`). */
	readonly setup_test: SetupTest;
	/** Backend capability flags; every case gates on `ws` and `rooms`. */
	readonly capabilities: BackendCapabilities;
	/** JSON-RPC endpoint path. Default `SPINE_RPC_PATH`. */
	readonly rpc_path?: string;
}

/** A JSON-RPC error object, as a refusal carries it. */
interface RoomRefusal {
	readonly code: number;
	readonly message: string;
	readonly data?: { readonly reason?: string; readonly retry_after?: unknown };
}

/** A room member, as the wire carries it. */
interface WireMember {
	member_id: string;
	actor_id: string;
	state: string | null;
}

/** An id no seat, member, or actor carries. */
const UNKNOWN_ID = '0b4f5b0e-1c8a-4d63-9a51-1f0c2a3b4c5d';

/** A member seated with no state, as the wire carries it. */
const member_of = (actor_id: string, member_id: string): WireMember => ({
	member_id,
	actor_id,
	state: null
});

/** A room notification as a socket received it: its method and params. */
type RoomEvent = [method: string, params: unknown];

const member_joined = (room_id: string, seq: number, member: WireMember): RoomEvent => [
	'room_member_joined',
	{ room_id, seq, member }
];
const member_left = (room_id: string, seq: number, member_id: string): RoomEvent => [
	'room_member_left',
	{ room_id, seq, member_id }
];
const seat_lost = (
	room_id: string,
	member_id: string,
	reason: string,
	moved_to: string | null = null
): RoomEvent => ['room_seat_lost', { room_id, member_id, reason, moved_to }];
const watch_ended = (room_id: string, reason: string): RoomEvent => [
	'room_watch_ended',
	{ room_id, reason }
];

/**
 * Register the rooms suite (module doc).
 *
 * @param options - the backend, its capabilities, and the fixture producer
 */
export const describe_rooms_ws_cross_tests = (options: RoomsWsCrossTestOptions): void => {
	const { setup_test, capabilities, rpc_path = SPINE_RPC_PATH } = options;
	const enabled = requires(capabilities, ['ws', 'rooms']);

	let next_id = 0;
	let next_room = 0;
	/** A fresh room id under `prefix` (`open:`, `scoped:<scope>:`, …), unique to the run. */
	const room = (prefix: string): string =>
		`${prefix}${++next_room}-${Math.random().toString(36).slice(2, 10)}`;

	const open = (account: WsSessionAccount): Promise<WsClient> =>
		open_session_ws(options, account, { admitted: true, default_timeout_ms: WAIT_MS });

	/** A request's result, failing on an error. */
	const call = <R = unknown>(ws: WsClient, method: string, params: unknown): Promise<R> =>
		ws.request<R>(`room_${++next_id}`, method, params, WAIT_MS);

	/** A request's error, failing on a result. */
	const refused = async (ws: WsClient, method: string, params: unknown): Promise<RoomRefusal> => {
		const id = `room_${++next_id}`;
		await ws.send({ jsonrpc: '2.0', id, method, params });
		const frame = await ws.wait_for<Partial<JsonrpcErrorResponseFrame>>(
			is_response_for(id),
			WAIT_MS
		);
		if (!frame.error) assert.fail(`${method}: expected a refusal, got ${JSON.stringify(frame)}`);
		return frame.error as RoomRefusal;
	};

	/** Assert a refusal's code and `data.reason` (`undefined` for none). */
	const assert_refusal = (
		error: RoomRefusal,
		code: number,
		reason: string | undefined,
		label: string
	): void => {
		assert.strictEqual(error.code, code, `${label}: code (${JSON.stringify(error)})`);
		assert.strictEqual(error.data?.reason, reason, `${label}: data.reason`);
	};

	/** The params of the first `method` notification matching `match`. */
	const heard = async <P>(
		ws: WsClient,
		method: string,
		match: (params: P) => boolean = () => true
	): Promise<unknown> =>
		(await ws.wait_for(is_notification_with<P>(method, match), WAIT_MS)).params;

	/** The params of every `method` notification received so far, for `room_id` when given. */
	const received = (ws: WsClient, method: string, room_id?: string): Array<unknown> =>
		ws.messages
			.filter(
				(m): m is JsonrpcNotificationFrame<{ room_id?: string }> =>
					(m as { method?: unknown }).method === method
			)
			.filter((m) => room_id === undefined || m.params.room_id === room_id)
			.map((m) => m.params);

	/** Every room notification for `room_id` received so far, in arrival order. */
	const events = (ws: WsClient, room_id: string): Array<RoomEvent> =>
		ws.messages
			.filter(
				(m): m is JsonrpcNotificationFrame<{ room_id?: string }> =>
					typeof (m as { method?: unknown }).method === 'string' &&
					(m as { method: string }).method.startsWith('room_') &&
					(m as JsonrpcNotificationFrame<{ room_id?: string }>).params?.room_id === room_id
			)
			.map((m) => [m.method, m.params]);

	/**
	 * A round trip on each client: a server-side call queued its frames before
	 * it answered, and a connection's frames go out in order, so once this
	 * answers, every frame the call sent a client has arrived. Every absence
	 * check, and every exact list, runs after one.
	 */
	const flush = async (clients: ReadonlyArray<WsClient>): Promise<void> => {
		for (const ws of clients) await call(ws, 'room_leave', { room_id: room('open:') });
	};

	const join = (ws: WsClient, params: Record<string, unknown>): Promise<RoomJoinOutput> =>
		call<RoomJoinOutput>(ws, 'room_join', params);

	/** Daemon-token RPC, for the `_testing_*` seams. */
	const backdoor = async <R>(
		fixture: TestFixture,
		method: string,
		params?: unknown
	): Promise<R> => {
		const result = await rpc_call_non_browser({
			app: fixture.fresh_transport({ origin: null }),
			path: rpc_path,
			method,
			params,
			headers: fixture.create_daemon_token_headers()
		});
		if (!result.ok) assert.fail(`${method} failed: ${JSON.stringify(result)}`);
		return result.result as R;
	};

	/** Close every client, whatever a case left open. */
	const close_all = async (clients: ReadonlyArray<WsClient>): Promise<void> => {
		await Promise.all(clients.map((client) => client.close()));
	};

	/** Open a socket on `account`'s API token, outside a browser context. */
	const open_token = (account: TestAccount): Promise<WsClient> =>
		create_admitted_ws_transport({
			base_url: options.base_url,
			ws_path: options.ws_path,
			cookies: [],
			origin: null,
			headers: { Authorization: `Bearer ${account.api_token}` },
			default_timeout_ms: WAIT_MS
		});

	/** A request sent now, its answer frame awaited later, whatever it holds. */
	const begin = async (
		ws: WsClient,
		method: string,
		params: unknown
	): Promise<{ result?: unknown; error?: RoomRefusal }> => {
		const id = `room_${++next_id}`;
		await ws.send({ jsonrpc: '2.0', id, method, params });
		return ws.wait_for(is_response_for(id), WAIT_MS);
	};

	let next_gate = 0;
	/** A fresh gate name, and a room id gated on it under `prefix` (`open:`, `pair:`, …). */
	const gated_room = (prefix: string): { gate: string; room_id: string } => {
		const gate = `g${++next_gate}-${Math.random().toString(36).slice(2, 10)}`;
		return { gate, room_id: room(`gate:${gate}:${prefix}`) };
	};

	/** `_testing_room_gate`'s `wait`: answers once a join or watch is parked on `gate`. */
	const gate_wait = (fixture: TestFixture, gate: string): Promise<{ parked: number }> =>
		backdoor(fixture, '_testing_room_gate', { gate, op: 'wait' });

	/** `_testing_room_gate`'s `release`: frees every join and watch parked on `gate` now. */
	const gate_release = (fixture: TestFixture, gate: string): Promise<{ released: number }> =>
		backdoor(fixture, '_testing_room_gate', { gate, op: 'release' });

	/** A request on a gated room, let through its gate at once; its result, failing on an error. */
	const through_gate = async <R>(
		fixture: TestFixture,
		gate: string,
		ws: WsClient,
		method: string,
		params: unknown
	): Promise<R> => {
		const answer = begin(ws, method, params);
		assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
		assert.deepStrictEqual(await gate_release(fixture, gate), { released: 1 });
		const frame = await answer;
		if (frame.error) assert.fail(`${method}: refused ${JSON.stringify(frame.error)}`);
		return frame.result as R;
	};

	describe('rooms over the socket (cross-process)', () => {
		test_if(enabled, 'a join answers the ICE servers, a TURN credential per seat', async () => {
			const fixture = await setup_test();
			const alice = await fixture.create_account();
			const bob = await fixture.create_account();
			const a = await open(alice);
			const b = await open(bob);
			try {
				const room_id = room('open:');
				const before = Math.floor(Date.now() / 1000);
				const seats = [await join(a, { room_id }), await join(b, { room_id })];
				const after = Math.floor(Date.now() / 1000);
				for (const { member_id, extra } of seats) {
					const { ice_servers } = extra as { ice_servers: Array<Record<string, unknown>> };
					assert.strictEqual(ice_servers.length, 2, JSON.stringify(extra));
					assert.deepStrictEqual(ice_servers[0], { urls: [TEST_ROOM_ICE_STUN_URL] });
					const turn = ice_servers[1] as { urls: unknown; username: string; credential: string };
					assert.deepStrictEqual(Object.keys(turn).sort(), ['credential', 'urls', 'username']);
					assert.deepStrictEqual(turn.urls, TEST_ROOM_ICE_TURN_URLS);
					const [expiry, user, ...rest] = turn.username.split(':');
					assert.strictEqual(user, member_id, "the TURN user is the member's id");
					assert.deepStrictEqual(rest, []);
					assert.match(expiry!, /^\d+$/);
					const expires_at = Number(expiry);
					// one second of slack each way for the server's clock read
					assert.ok(
						expires_at >= before + TEST_ROOM_ICE_TTL_SECONDS - 1 &&
							expires_at <= after + TEST_ROOM_ICE_TTL_SECONDS + 1,
						`expiry ${expires_at} outside ${before}..${after} + the TTL`
					);
					assert.deepStrictEqual(
						turn_credential(new TurnSecret(TEST_ROOM_ICE_SECRET), expires_at, member_id),
						{ username: turn.username, credential: turn.credential },
						"the credential is the TS twin's"
					);
				}
			} finally {
				await close_all([a, b]);
			}
		});

		test_if(enabled, 'members join, relay, set state, and leave, in seq order', async () => {
			const fixture = await setup_test();
			const alice = await fixture.create_account();
			const bob = await fixture.create_account();
			const a = await open(alice);
			const b = await open(bob);
			try {
				const room_id = room('open:');
				const joined_a = await join(a, { room_id, state: 'muted' });
				const member_a = joined_a.member_id;
				assert.deepStrictEqual(joined_a, {
					room_id,
					member_id: member_a,
					seq: 1,
					members: [{ member_id: member_a, actor_id: alice.actor.id, state: 'muted' }],
					topology: 'mesh',
					// the ICE case pins it
					extra: joined_a.extra
				});
				// the room's events reach the joiner ahead of its answer, so none
				// waits unseen: its own join was never sent to it
				assert.deepStrictEqual(received(a, 'room_member_joined', room_id), []);

				const joined_b = await join(b, { room_id });
				const member_b = joined_b.member_id;
				assert.strictEqual(joined_b.seq, 2);
				assert.deepStrictEqual(joined_b.members, [
					{ member_id: member_a, actor_id: alice.actor.id, state: 'muted' },
					{ member_id: member_b, actor_id: bob.actor.id, state: null }
				] satisfies Array<WireMember>);
				assert.deepStrictEqual(await heard(a, 'room_member_joined'), {
					room_id,
					seq: 2,
					member: { member_id: member_b, actor_id: bob.actor.id, state: null }
				});

				// to one member, then to the room minus the sender
				assert.strictEqual(
					await call(b, 'room_send', { room_id, to: member_a, payload: 'offer' }),
					null
				);
				assert.deepStrictEqual(
					await heard<{ seq: number }>(a, 'room_message', (p) => p.seq === 3),
					{ room_id, seq: 3, from: member_b, to: member_a, payload: 'offer' }
				);
				assert.strictEqual(await call(b, 'room_send', { room_id, to: null, payload: 'hi' }), null);
				assert.deepStrictEqual(
					await heard<{ seq: number }>(a, 'room_message', (p) => p.seq === 4),
					{ room_id, seq: 4, from: member_b, to: null, payload: 'hi' }
				);
				// the sender heard neither of its own messages
				assert.deepStrictEqual(received(b, 'room_message', room_id), []);

				assert.deepStrictEqual(await call(a, 'room_state_set', { room_id, state: 'live' }), {
					seq: 5
				});
				assert.deepStrictEqual(await heard(b, 'room_member_state'), {
					room_id,
					seq: 5,
					member_id: member_a,
					state: 'live'
				});
				assert.deepStrictEqual(received(a, 'room_member_state', room_id), []);

				assert.deepStrictEqual(await call(a, 'room_leave', { room_id }), { left: true });
				// who left, never why
				assert.deepStrictEqual(await heard(b, 'room_member_left'), {
					room_id,
					seq: 6,
					member_id: member_a
				});
				assert.deepStrictEqual(await call(a, 'room_leave', { room_id }), { left: false });
			} finally {
				await close_all([a, b]);
			}
		});

		test_if(enabled, 'a watch sees the members without a seat', async () => {
			const fixture = await setup_test();
			const watcher_account = await fixture.create_account();
			const member_account = await fixture.create_account();
			const watcher = await open(watcher_account);
			const member = await open(member_account);
			try {
				const room_id = room('watch:');
				// the `watch:` rule admits a watch and denies a join
				assert.deepStrictEqual(await call<RoomOccupancy>(watcher, 'room_watch', { room_id }), {
					room_id,
					seq: 0,
					members: []
				});
				assert_refusal(
					await refused(member, 'room_join', { room_id }),
					JSONRPC_ERROR_CODES.not_found,
					ERROR_ROOM_NOT_FOUND,
					'join of a watch-only room'
				);

				const open_room = room('open:');
				await call(watcher, 'room_watch', { room_id: open_room });
				const joined = await join(member, { room_id: open_room, state: 's0' });
				assert.deepStrictEqual(await heard(watcher, 'room_member_joined'), {
					room_id: open_room,
					seq: 1,
					member: { member_id: joined.member_id, actor_id: member_account.actor.id, state: 's0' }
				});
				await call(member, 'room_state_set', { room_id: open_room, state: 's1' });
				assert.deepStrictEqual(await heard(watcher, 'room_member_state'), {
					room_id: open_room,
					seq: 2,
					member_id: joined.member_id,
					state: 's1'
				});
				// watching again answers the occupancy again
				assert.deepStrictEqual(
					await call<RoomOccupancy>(watcher, 'room_watch', { room_id: open_room }),
					{
						room_id: open_room,
						seq: 2,
						members: [
							{ member_id: joined.member_id, actor_id: member_account.actor.id, state: 's1' }
						]
					}
				);
				// a watcher gets no messages
				await call(member, 'room_send', { room_id: open_room, to: null, payload: 'p' });
				assert.deepStrictEqual(await call(watcher, 'room_unwatch', { room_id: open_room }), {
					unwatched: true
				});
				assert.deepStrictEqual(received(watcher, 'room_message', open_room), []);
				assert.deepStrictEqual(await call(watcher, 'room_unwatch', { room_id: open_room }), {
					unwatched: false
				});
			} finally {
				await close_all([watcher, member]);
			}
		});

		test_if(enabled, 'refusals answer their codes and reasons', async () => {
			const fixture = await setup_test();
			const account = await fixture.create_account();
			const ws = await open(account);
			try {
				// denied and missing read the same
				for (const method of ['room_join', 'room_watch']) {
					assert_refusal(
						await refused(ws, method, { room_id: 'closed:x' }),
						JSONRPC_ERROR_CODES.not_found,
						ERROR_ROOM_NOT_FOUND,
						`${method} of a denied room`
					);
					assert_refusal(
						await refused(ws, method, { room_id: room('scoped::') }),
						JSONRPC_ERROR_CODES.not_found,
						ERROR_ROOM_NOT_FOUND,
						`${method} of a room with an empty scope`
					);
				}
				// a malformed room id is the input schema's reasonless refusal
				for (const room_id of ['has space', '', 'x'.repeat(129), 'café']) {
					assert_refusal(
						await refused(ws, 'room_join', { room_id }),
						JSONRPC_ERROR_CODES.invalid_params,
						undefined,
						`room id ${JSON.stringify(room_id)}`
					);
				}
				// unknown keys, and a `to` that is required
				assert_refusal(
					await refused(ws, 'room_join', { room_id: room('open:'), extra: 1 }),
					JSONRPC_ERROR_CODES.invalid_params,
					undefined,
					'an unknown key'
				);
				assert_refusal(
					await refused(ws, 'room_send', { room_id: room('open:'), payload: 'x' }),
					JSONRPC_ERROR_CODES.invalid_params,
					undefined,
					'a send without `to`'
				);

				const room_id = room('open:');
				assert_refusal(
					await refused(ws, 'room_send', { room_id, to: null, payload: 'x' }),
					JSONRPC_ERROR_CODES.conflict,
					ERROR_ROOM_NOT_JOINED,
					'a send before joining'
				);
				assert_refusal(
					await refused(ws, 'room_state_set', { room_id, state: 'x' }),
					JSONRPC_ERROR_CODES.conflict,
					ERROR_ROOM_NOT_JOINED,
					'a state set before joining'
				);
				// the bounds are UTF-8 bytes: one more than the bound, in two-byte characters
				assert_refusal(
					await refused(ws, 'room_join', {
						room_id,
						state: 'é'.repeat(DEFAULT_ROOM_MAX_STATE_BYTES / 2) + 'x'
					}),
					JSONRPC_ERROR_CODES.invalid_params,
					ERROR_ROOM_STATE_TOO_LARGE,
					'a join state over the bound'
				);
				const { member_id } = await join(ws, {
					room_id,
					state: 'é'.repeat(DEFAULT_ROOM_MAX_STATE_BYTES / 2)
				});
				assert_refusal(
					await refused(ws, 'room_state_set', {
						room_id,
						state: 'x'.repeat(DEFAULT_ROOM_MAX_STATE_BYTES + 1)
					}),
					JSONRPC_ERROR_CODES.invalid_params,
					ERROR_ROOM_STATE_TOO_LARGE,
					'a state over the bound'
				);
				assert_refusal(
					await refused(ws, 'room_send', {
						room_id,
						to: null,
						payload: 'x'.repeat(DEFAULT_ROOM_MAX_PAYLOAD_BYTES + 1)
					}),
					JSONRPC_ERROR_CODES.invalid_params,
					ERROR_ROOM_PAYLOAD_TOO_LARGE,
					'a payload over the bound'
				);
				assert_refusal(
					await refused(ws, 'room_send', {
						room_id,
						to: UNKNOWN_ID,
						payload: 'x'
					}),
					JSONRPC_ERROR_CODES.not_found,
					ERROR_ROOM_MEMBER_NOT_FOUND,
					'a send to no member'
				);
				// nor may a member address itself
				assert_refusal(
					await refused(ws, 'room_send', { room_id, to: member_id, payload: 'x' }),
					JSONRPC_ERROR_CODES.not_found,
					ERROR_ROOM_MEMBER_NOT_FOUND,
					'a send to the sender'
				);
			} finally {
				await ws.close();
			}
		});

		test_if(
			enabled,
			'a room past its cap is full, and the admin rule reads the grant',
			async () => {
				const fixture = await setup_test();
				const accounts = [
					await fixture.create_account(),
					await fixture.create_account(),
					await fixture.create_account()
				];
				const clients: Array<WsClient> = [];
				try {
					for (const account of accounts) clients.push(await open(account));
					const [a, b, c] = clients as [WsClient, WsClient, WsClient];
					const pair = room('pair:');
					const seated_a = await join(a, { room_id: pair });
					const seated_b = await join(b, { room_id: pair });
					assert_refusal(
						await refused(c, 'room_join', { room_id: pair }),
						JSONRPC_ERROR_CODES.conflict,
						ERROR_ROOM_FULL,
						'a third member of a pair'
					);
					// a refused join displaced nothing
					await flush([a]);
					assert.deepStrictEqual(events(a, pair), [
						member_joined(pair, 2, {
							member_id: seated_b.member_id,
							actor_id: accounts[1]!.actor.id,
							state: null
						})
					]);
					// a seat freed is a seat taken
					await call(b, 'room_leave', { room_id: pair });
					const seated_c = await join(c, { room_id: pair });
					assert.deepStrictEqual(
						seated_c.members.map((m) => m.member_id),
						[seated_a.member_id, seated_c.member_id]
					);

					// a member without the global admin role is denied, the keeper admitted
					const admin_room = room('admin:');
					assert_refusal(
						await refused(a, 'room_join', { room_id: admin_room }),
						JSONRPC_ERROR_CODES.not_found,
						ERROR_ROOM_NOT_FOUND,
						'a non-admin join of an admin room'
					);
					const keeper = await open(fixture);
					clients.push(keeper);
					const joined = await join(keeper, { room_id: admin_room });
					assert.strictEqual(joined.members[0]?.actor_id, fixture.actor.id);
					// and a fresh admin too, its grant read live: revoked, the same
					// socket's next watch is denied
					const admin_account = await fixture.create_account({ roles: [ROLE_ADMIN] });
					const admin = await open(admin_account);
					clients.push(admin);
					await call(admin, 'room_watch', { room_id: admin_room });
					const role_grant_id = await create_active_role_grant(fixture, admin_account, {
						rpc_path
					});
					const revoked = await rpc_call({
						app: fixture.transport,
						path: rpc_path,
						method: 'role_grant_revoke',
						params: { actor_id: admin_account.actor.id, role_grant_id },
						headers: fixture.create_session_headers()
					});
					if (!revoked.ok) assert.fail(`revoke failed: ${JSON.stringify(revoked)}`);
					for (const method of ['room_watch', 'room_join']) {
						assert_refusal(
							await refused(admin, method, { room_id: room('admin:') }),
							JSONRPC_ERROR_CODES.not_found,
							ERROR_ROOM_NOT_FOUND,
							`${method} of an admin room once the grant is revoked`
						);
					}
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(enabled, 'a connection watches at most its maximum of rooms', async () => {
			const fixture = await setup_test();
			const ws = await open(await fixture.create_account());
			try {
				const base = room('open:');
				for (let i = 0; i < DEFAULT_ROOM_MAX_WATCHES_PER_CONNECTION; i++) {
					await call(ws, 'room_watch', { room_id: `${base}-${i}` });
				}
				assert_refusal(
					await refused(ws, 'room_watch', { room_id: `${base}-past` }),
					JSONRPC_ERROR_CODES.conflict,
					ERROR_ROOM_WATCH_LIMIT,
					'a watch past the maximum'
				);
				// re-watching a watched room is no new watch
				await call(ws, 'room_watch', { room_id: `${base}-0` });
				// an unwatch frees a slot
				await call(ws, 'room_unwatch', { room_id: `${base}-0` });
				await call(ws, 'room_watch', { room_id: `${base}-past` });
			} finally {
				await ws.close();
			}
		});

		test_if(enabled, 'over HTTP the room verbs answer method_not_found', async () => {
			const fixture = await setup_test();
			for (const spec of all_room_action_specs) {
				const result = await rpc_call({
					app: fixture.transport,
					path: rpc_path,
					method: spec.method,
					params: { room_id: room('open:') },
					headers: fixture.create_session_headers()
				});
				assert.ok(!result.ok, `${spec.method} over HTTP succeeded`);
				if (!result.ok) {
					assert.strictEqual(
						result.error.code,
						JSONRPC_ERROR_CODES.method_not_found,
						`${spec.method} over HTTP`
					);
				}
			}
		});

		test_if(enabled, 'one seat per actor: the newest admitted join moves the other', async () => {
			const fixture = await setup_test();
			const account = await fixture.create_account();
			const s1 = await open(account);
			const s2 = await open(account);
			const watcher = await open(await fixture.create_account());
			const clients = [s1, s2, watcher];
			try {
				const first = room('open:');
				const second = room('open:');
				await call(watcher, 'room_watch', { room_id: first });
				await call(watcher, 'room_watch', { room_id: second });
				const m1 = (await join(s1, { room_id: first })).member_id;
				const m2 = (await join(s2, { room_id: second })).member_id;
				await flush(clients);
				// the moved seat alone hears why, and where
				assert.deepStrictEqual(events(s1, first), [seat_lost(first, m1, 'moved', second)]);
				assert.deepStrictEqual(events(s2, second), []);
				// one room hears a seat leave, the other a seat join, and neither that it moved
				assert.deepStrictEqual(events(watcher, first), [
					member_joined(first, 1, member_of(account.actor.id, m1)),
					member_left(first, 2, m1)
				]);
				assert.deepStrictEqual(events(watcher, second), [
					member_joined(second, 1, member_of(account.actor.id, m2))
				]);
				// the moved seat is gone from its room, and sends nothing more
				assert.deepStrictEqual(
					await call<RoomOccupancy>(watcher, 'room_watch', { room_id: first }),
					{ room_id: first, seq: 2, members: [] }
				);
				assert_refusal(
					await refused(s1, 'room_send', { room_id: first, to: null, payload: 'x' }),
					JSONRPC_ERROR_CODES.conflict,
					ERROR_ROOM_NOT_JOINED,
					'a send from a moved seat'
				);

				// a rejoin naming the moved seat would take the newer seat back: refused,
				// and the newer seat untouched
				assert_refusal(
					await refused(s1, 'room_join', { room_id: first, rejoin_of: m1 }),
					JSONRPC_ERROR_CODES.conflict,
					ERROR_ROOM_SEAT_MOVED,
					'a rejoin of a moved seat'
				);
				await flush(clients);
				assert.deepStrictEqual(events(s2, second), []);
				assert.deepStrictEqual(events(watcher, second), [
					member_joined(second, 1, member_of(account.actor.id, m2))
				]);
			} finally {
				await close_all(clients);
			}
		});

		test_if(
			enabled,
			'a join of the room its actor sits in moves the seat to a fresh id, from either socket',
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const s1 = await open(account);
				const s2 = await open(account);
				const watcher = await open(await fixture.create_account());
				const clients = [s1, s2, watcher];
				try {
					const room_id = room('open:');
					await call(watcher, 'room_watch', { room_id });
					const m1 = (await join(s1, { room_id })).member_id;
					// on the same connection
					const m2 = (await join(s1, { room_id })).member_id;
					// and on another socket of the actor
					const third = await join(s2, { room_id });
					const m3 = third.member_id;
					assert.strictEqual(new Set([m1, m2, m3]).size, 3, 'each join seats a fresh id');
					assert.strictEqual(third.seq, 5);
					assert.deepStrictEqual(third.members, [member_of(account.actor.id, m3)]);
					await flush(clients);
					// the room hears each seat leave before its successor joins, in seq order
					assert.deepStrictEqual(events(watcher, room_id), [
						member_joined(room_id, 1, member_of(account.actor.id, m1)),
						member_left(room_id, 2, m1),
						member_joined(room_id, 3, member_of(account.actor.id, m2)),
						member_left(room_id, 4, m2),
						member_joined(room_id, 5, member_of(account.actor.id, m3))
					]);
					assert.deepStrictEqual(events(s1, room_id), [
						seat_lost(room_id, m1, 'moved', room_id),
						seat_lost(room_id, m2, 'moved', room_id)
					]);
					assert.deepStrictEqual(events(s2, room_id), []);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'a move within a full room is admitted; a join refused as full keeps the seat it would move',
			async () => {
				const fixture = await setup_test();
				const mover = await fixture.create_account();
				const partner = await fixture.create_account();
				const blocked = await fixture.create_account();
				const a1 = await open(mover);
				const a2 = await open(mover);
				const b = await open(partner);
				const c = await open(blocked);
				const watcher = await open(await fixture.create_account());
				const clients = [a1, a2, b, c, watcher];
				try {
					const pair = room('pair:');
					const ma1 = (await join(a1, { room_id: pair })).member_id;
					const mb = (await join(b, { room_id: pair })).member_id;
					// full, but the seat it moves frees the place it takes
					const moved = await join(a2, { room_id: pair });
					const ma2 = moved.member_id;
					assert.strictEqual(moved.seq, 4);
					assert.deepStrictEqual(moved.members, [
						{ member_id: mb, actor_id: partner.actor.id, state: null },
						{ member_id: ma2, actor_id: mover.actor.id, state: null }
					] satisfies Array<WireMember>);
					await flush([a1, a2, b]);
					assert.deepStrictEqual(events(b, pair), [
						member_left(pair, 3, ma1),
						member_joined(pair, 4, { member_id: ma2, actor_id: mover.actor.id, state: null })
					]);
					assert.deepStrictEqual(events(a1, pair), [
						member_joined(pair, 2, { member_id: mb, actor_id: partner.actor.id, state: null }),
						seat_lost(pair, ma1, 'moved', pair)
					]);
					assert.deepStrictEqual(events(a2, pair), []);

					// a seated actor's join of a full room is refused before it moves anything
					const home = room('open:');
					await call(watcher, 'room_watch', { room_id: home });
					const mc = (await join(c, { room_id: home })).member_id;
					assert_refusal(
						await refused(c, 'room_join', { room_id: pair }),
						JSONRPC_ERROR_CODES.conflict,
						ERROR_ROOM_FULL,
						'a seated actor joining a full room'
					);
					await flush([c, watcher, b]);
					assert.deepStrictEqual(events(watcher, home), [
						member_joined(home, 1, { member_id: mc, actor_id: blocked.actor.id, state: null })
					]);
					assert.deepStrictEqual(events(c, home), []);
					assert.strictEqual(events(b, pair).length, 2, 'the full room heard nothing');
					assert.strictEqual(
						await call(c, 'room_send', { room_id: home, to: null, payload: 'still here' }),
						null
					);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'the rejoin guard: a seat its disconnect released is seated again, unless its actor sat elsewhere since; an unknown one joins fresh',
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const other_account = await fixture.create_account();
				const half_account = await fixture.create_account();
				const watcher = await open(await fixture.create_account());
				const clients = [watcher];
				const open_tab = async (): Promise<WsClient> => {
					const ws = await open(account);
					clients.push(ws);
					return ws;
				};
				/** Close `ws`, then wait for its seat's leave, which the server's release sends. */
				const drop = async (ws: WsClient, member_id: string): Promise<void> => {
					await ws.close();
					await heard<{ member_id: string }>(
						watcher,
						'room_member_left',
						(p) => p.member_id === member_id
					);
				};
				try {
					const room_id = room('open:');
					await call(watcher, 'room_watch', { room_id });

					// released by its disconnect and not moved since: rejoined, to a fresh id
					const s1 = await open_tab();
					const m1 = (await join(s1, { room_id })).member_id;
					await drop(s1, m1);
					const s2 = await open_tab();
					const m2 = (await join(s2, { room_id, rejoin_of: m1 })).member_id;
					assert.notStrictEqual(m2, m1);

					// naming it again, while no other join has seated its actor, seats it
					// again, moving the first rejoin's seat
					const s3 = await open_tab();
					const m3 = (await join(s3, { room_id, rejoin_of: m1 })).member_id;
					await flush([s2, s3, watcher]);
					assert.deepStrictEqual(events(s2, room_id), [seat_lost(room_id, m2, 'moved', room_id)]);
					assert.deepStrictEqual(events(s3, room_id), []);

					// released by its disconnect, then its actor seated elsewhere: refused,
					// as is the seat the rejoins named, and the seat elsewhere untouched
					await drop(s3, m3);
					const elsewhere = room('open:');
					await call(watcher, 'room_watch', { room_id: elsewhere });
					const s4 = await open_tab();
					const m4 = (await join(s4, { room_id: elsewhere })).member_id;
					for (const [rejoin_of, label] of [
						[m3, 'a released seat'],
						[m1, 'a seat rejoins took back']
					] as const) {
						assert_refusal(
							await refused(await open_tab(), 'room_join', { room_id, rejoin_of }),
							JSONRPC_ERROR_CODES.conflict,
							ERROR_ROOM_SEAT_MOVED,
							`a rejoin of ${label}, once its actor sat elsewhere`
						);
					}
					await flush([s4, watcher]);
					assert.deepStrictEqual(events(s4, elsewhere), []);
					assert.deepStrictEqual(events(watcher, elsewhere), [
						member_joined(elsewhere, 1, member_of(account.actor.id, m4))
					]);

					// a rejoin taking back a seat its old socket still holds, that socket's
					// close not yet seen, leaves the seat named: once the rejoin's socket
					// closes too, naming it again is seated
					const half_room = room('open:');
					await call(watcher, 'room_watch', { room_id: half_room });
					const half_open = await open(half_account);
					clients.push(half_open);
					const h1 = (await join(half_open, { room_id: half_room })).member_id;
					const rejoin_tab = await open(half_account);
					clients.push(rejoin_tab);
					const h2 = (await join(rejoin_tab, { room_id: half_room, rejoin_of: h1 })).member_id;
					await drop(rejoin_tab, h2);
					const again_tab = await open(half_account);
					clients.push(again_tab);
					const h3 = (await join(again_tab, { room_id: half_room, rejoin_of: h1 })).member_id;
					assert.strictEqual(new Set([h1, h2, h3]).size, 3);
					await flush([half_open, watcher]);
					// h1 was still seated when the rejoin took it back
					assert.deepStrictEqual(events(half_open, half_room), [
						seat_lost(half_room, h1, 'moved', half_room)
					]);

					// a rejoin naming a seat the registry never held is a fresh join
					const other = await open(other_account);
					clients.push(other);
					const m5 = (await join(other, { room_id, rejoin_of: UNKNOWN_ID })).member_id;
					assert.notStrictEqual(m5, UNKNOWN_ID);

					await flush([watcher]);
					assert.deepStrictEqual(events(watcher, room_id), [
						member_joined(room_id, 1, member_of(account.actor.id, m1)),
						member_left(room_id, 2, m1),
						member_joined(room_id, 3, member_of(account.actor.id, m2)),
						member_left(room_id, 4, m2),
						member_joined(room_id, 5, member_of(account.actor.id, m3)),
						member_left(room_id, 6, m3),
						member_joined(room_id, 7, {
							member_id: m5,
							actor_id: other_account.actor.id,
							state: null
						})
					]);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'a member watching its own room hears its own join and state, never its own message',
			async () => {
				const fixture = await setup_test();
				const self_account = await fixture.create_account();
				const other_account = await fixture.create_account();
				const self = await open(self_account);
				const other = await open(other_account);
				try {
					const room_id = room('open:');
					await call(self, 'room_watch', { room_id });
					const ms = (await join(self, { room_id })).member_id;
					const mo = (await join(other, { room_id })).member_id;
					await call(self, 'room_send', { room_id, to: null, payload: 'mine' });
					await call(self, 'room_state_set', { room_id, state: 'live' });
					await call(other, 'room_send', { room_id, to: null, payload: 'theirs' });
					await flush([self, other]);
					const state: RoomEvent = [
						'room_member_state',
						{ room_id, seq: 4, member_id: ms, state: 'live' }
					];
					assert.deepStrictEqual(events(self, room_id), [
						member_joined(room_id, 1, {
							member_id: ms,
							actor_id: self_account.actor.id,
							state: null
						}),
						member_joined(room_id, 2, {
							member_id: mo,
							actor_id: other_account.actor.id,
							state: null
						}),
						state,
						['room_message', { room_id, seq: 5, from: mo, to: null, payload: 'theirs' }]
					]);
					assert.deepStrictEqual(events(other, room_id), [
						['room_message', { room_id, seq: 3, from: ms, to: null, payload: 'mine' }],
						state
					]);
				} finally {
					await close_all([self, other]);
				}
			}
		);

		test_if(enabled, 'an emptied room is gone, its seq starting again at zero', async () => {
			const fixture = await setup_test();
			const ws = await open(await fixture.create_account());
			try {
				const room_id = room('open:');
				assert.strictEqual((await join(ws, { room_id })).seq, 1);
				await call(ws, 'room_leave', { room_id });
				assert.deepStrictEqual(await call<RoomOccupancy>(ws, 'room_watch', { room_id }), {
					room_id,
					seq: 0,
					members: []
				});
				// a watched room is kept when its last seat leaves
				assert.strictEqual((await join(ws, { room_id })).seq, 1);
				await call(ws, 'room_leave', { room_id });
				assert.deepStrictEqual(await call<RoomOccupancy>(ws, 'room_watch', { room_id }), {
					room_id,
					seq: 2,
					members: []
				});
				// and gone with its last watch
				await call(ws, 'room_unwatch', { room_id });
				assert.deepStrictEqual(await call<RoomOccupancy>(ws, 'room_watch', { room_id }), {
					room_id,
					seq: 0,
					members: []
				});
			} finally {
				await ws.close();
			}
		});

		test_if(enabled, "a closed socket's seats leave, the room told no reason", async () => {
			const fixture = await setup_test();
			const stays = await open(await fixture.create_account());
			const goes = await open(await fixture.create_account());
			try {
				const room_id = room('open:');
				await join(stays, { room_id });
				const { member_id } = await join(goes, { room_id });
				await heard(stays, 'room_member_joined');
				await goes.close();
				assert.deepStrictEqual(await heard(stays, 'room_member_left'), {
					room_id,
					seq: 3,
					member_id
				});
			} finally {
				await close_all([stays, goes]);
			}
		});

		/** The rooms of the eviction layout, by name. */
		type EvictRoom = 's1' | 'x1' | 'w2' | 'o';
		const EVICT_ROOMS: ReadonlyArray<EvictRoom> = ['s1', 'x1', 'w2', 'o'];

		/** One eviction case: its target, what it removes, and how the removed hear why. */
		interface EvictCase {
			readonly label: string;
			readonly target: (ids: { evictee: string; s1: string }) => Record<string, unknown>;
			readonly reason: string;
			/** The reason as the removed seats and watches are told it. */
			readonly told: string;
			readonly counts: { seats: number; watches: number };
			readonly ends: {
				evictee_seat: boolean;
				stayer_seat: boolean;
				watcher_watch: boolean;
				evictee_watches: ReadonlyArray<EvictRoom>;
			};
		}

		/**
		 * The eviction cases, each over one layout: in `s1` (`scoped:g1:`) the
		 * evictee then the stayer are seated and the watcher watches; the evictee
		 * also watches `s1`, `x1` (`scoped:g1:` too), `w2` (`scoped:g2:`), and `o`
		 * (`open:`). In each room, every seat and watch the target matches is
		 * removed before anyone is told, so a removed watch hears no leave.
		 */
		const evict_cases: Array<EvictCase> = [
			{
				label: 'a scope ends its seats and watches, and no other scope',
				target: () => ({ kind: 'scope', scope: 'g1' }),
				reason: 'removed',
				told: 'removed',
				counts: { seats: 2, watches: 3 },
				ends: {
					evictee_seat: true,
					stayer_seat: true,
					watcher_watch: true,
					evictee_watches: ['s1', 'x1']
				}
			},
			{
				label: "an actor within a scope ends that actor's seat and watches under it",
				target: ({ evictee }) => ({ kind: 'actor_in_scope', actor_id: evictee, scope: 'g1' }),
				reason: 'removed',
				told: 'removed',
				counts: { seats: 1, watches: 2 },
				ends: {
					evictee_seat: true,
					stayer_seat: false,
					watcher_watch: false,
					evictee_watches: ['s1', 'x1']
				}
			},
			{
				label: "an actor within a room ends that actor's seat and watch there alone",
				target: ({ evictee, s1 }) => ({ kind: 'actor_in_room', actor_id: evictee, room_id: s1 }),
				reason: 'access_ended',
				told: 'access_ended',
				counts: { seats: 1, watches: 1 },
				ends: {
					evictee_seat: true,
					stayer_seat: false,
					watcher_watch: false,
					evictee_watches: ['s1']
				}
			},
			{
				label: 'a room closes it, told `room_closed`',
				target: ({ s1 }) => ({ kind: 'room', room_id: s1 }),
				reason: 'closed',
				told: 'room_closed',
				counts: { seats: 2, watches: 2 },
				ends: {
					evictee_seat: true,
					stayer_seat: true,
					watcher_watch: true,
					evictee_watches: ['s1']
				}
			},
			{
				label: "an actor ends that actor's seat and every watch",
				target: ({ evictee }) => ({ kind: 'actor', actor_id: evictee }),
				reason: 'removed',
				told: 'removed',
				counts: { seats: 1, watches: 4 },
				ends: {
					evictee_seat: true,
					stayer_seat: false,
					watcher_watch: false,
					evictee_watches: ['s1', 'x1', 'w2', 'o']
				}
			},
			{
				label: "another scope ends only that scope's watch",
				target: () => ({ kind: 'scope', scope: 'g2' }),
				reason: 'removed',
				told: 'removed',
				counts: { seats: 0, watches: 1 },
				ends: {
					evictee_seat: false,
					stayer_seat: false,
					watcher_watch: false,
					evictee_watches: ['w2']
				}
			},
			{
				label: 'a target naming no one removes nothing',
				target: () => ({ kind: 'actor', actor_id: UNKNOWN_ID }),
				reason: 'removed',
				told: 'removed',
				counts: { seats: 0, watches: 0 },
				ends: {
					evictee_seat: false,
					stayer_seat: false,
					watcher_watch: false,
					evictee_watches: []
				}
			}
		];

		for (const { label, target, reason, told, counts, ends } of evict_cases) {
			test_if(enabled, `an eviction: ${label}`, async () => {
				const fixture = await setup_test();
				const evictee_account = await fixture.create_account();
				const stayer_account = await fixture.create_account();
				const evictee = await open(evictee_account);
				const stayer = await open(stayer_account);
				const watcher = await open(await fixture.create_account());
				const clients = [evictee, stayer, watcher];
				try {
					const rooms: Record<EvictRoom, string> = {
						s1: room('scoped:g1:'),
						x1: room('scoped:g1:'),
						w2: room('scoped:g2:'),
						o: room('open:')
					};
					const { s1 } = rooms;
					await call(watcher, 'room_watch', { room_id: s1 });
					for (const room_id of Object.values(rooms)) {
						await call(evictee, 'room_watch', { room_id });
					}
					const me = (await join(evictee, { room_id: s1 })).member_id;
					const mt = (await join(stayer, { room_id: s1 })).member_id;
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_room_evict', {
							target: target({ evictee: evictee_account.actor.id, s1 }),
							reason
						}),
						{ ...counts, pending: 0 }
					);
					await flush(clients);

					// what each socket heard in `s1`, as the registry sends it: every
					// removed seat's leave to the seats and watches that remain, its
					// `room_seat_lost` to its own socket, then each removed watch's end
					const removed_seats = [
						...(ends.evictee_seat ? [{ member_id: me, ws: evictee }] : []),
						...(ends.stayer_seat ? [{ member_id: mt, ws: stayer }] : [])
					];
					const evictee_watch_ended = ends.evictee_watches.includes('s1');
					const expected = (
						ws: WsClient,
						before: Array<RoomEvent>,
						remains: boolean,
						watch_removed: boolean
					): Array<RoomEvent> => [
						...before,
						...removed_seats.flatMap(({ member_id, ws: seat_ws }, i): Array<RoomEvent> => [
							...(remains ? [member_left(s1, 3 + i, member_id)] : []),
							...(seat_ws === ws ? [seat_lost(s1, member_id, told)] : [])
						]),
						...(watch_removed ? [watch_ended(s1, told)] : [])
					];
					const joins = [
						member_joined(s1, 1, {
							member_id: me,
							actor_id: evictee_account.actor.id,
							state: null
						}),
						member_joined(s1, 2, { member_id: mt, actor_id: stayer_account.actor.id, state: null })
					];
					assert.deepStrictEqual(
						events(evictee, s1),
						expected(
							evictee,
							joins,
							!ends.evictee_seat || !evictee_watch_ended,
							evictee_watch_ended
						),
						'the evictee'
					);
					// the stayer joined second, so heard no join
					assert.deepStrictEqual(
						events(stayer, s1),
						expected(stayer, [], !ends.stayer_seat, false),
						'the stayer'
					);
					assert.deepStrictEqual(
						events(watcher, s1),
						expected(watcher, joins, !ends.watcher_watch, ends.watcher_watch),
						'the watcher'
					);
					// the evictee's other watches: ended as the row says, the rest intact
					for (const name of EVICT_ROOMS) {
						const room_id = rooms[name];
						const ended = ends.evictee_watches.includes(name);
						if (room_id !== s1) {
							assert.deepStrictEqual(
								events(evictee, room_id),
								ended ? [watch_ended(room_id, told)] : [],
								name
							);
						}
						assert.deepStrictEqual(
							await call(evictee, 'room_unwatch', { room_id }),
							{ unwatched: !ended },
							`the evictee's watch of ${name}`
						);
					}
					// an evicted seat sends nothing more; a kept one still sends
					for (const [ws, removed] of [
						[evictee, ends.evictee_seat],
						[stayer, ends.stayer_seat]
					] as const) {
						const params = { room_id: s1, to: null, payload: 'x' };
						if (removed) {
							assert_refusal(
								await refused(ws, 'room_send', params),
								JSONRPC_ERROR_CODES.conflict,
								ERROR_ROOM_NOT_JOINED,
								'a send from an evicted seat'
							);
						} else {
							assert.strictEqual(await call(ws, 'room_send', params), null);
						}
					}
				} finally {
					await close_all(clients);
				}
			});
		}

		test_if(
			enabled,
			'the room limiter charges escaped bytes per connection; a watch and a leave still answer past it',
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const ws = await open(account);
				try {
					const room_id = room('open:');
					await join(ws, { room_id });
					// a max-size payload whose every byte escapes to six: a few fill the
					// default byte budget, far below its request count
					const payload = '\u0001'.repeat(DEFAULT_ROOM_MAX_PAYLOAD_BYTES);
					let sent = 0;
					let limited: RoomRefusal | null = null;
					while (sent < 10) {
						const id = `room_${++next_id}`;
						await ws.send({
							jsonrpc: '2.0',
							id,
							method: 'room_send',
							params: { room_id, to: null, payload }
						});
						const frame = await ws.wait_for<Partial<JsonrpcErrorResponseFrame>>(
							is_response_for(id),
							WAIT_MS
						);
						if (frame.error) {
							limited = frame.error as RoomRefusal;
							break;
						}
						sent++;
					}
					assert.ok(limited, 'the byte budget never refused');
					assert.ok(sent >= 2, `refused after only ${sent} sends`);
					assert_refusal(limited, JSONRPC_ERROR_CODES.rate_limited, undefined, 'past the budget');
					const retry_after = limited.data?.retry_after;
					assert.ok(
						typeof retry_after === 'number' && Number.isInteger(retry_after) && retry_after >= 1,
						`retry_after: ${JSON.stringify(retry_after)}`
					);
					// what the limiter doesn't charge still runs
					await call(ws, 'room_watch', { room_id: room('open:') });
					assert.deepStrictEqual(await call(ws, 'room_leave', { room_id }), { left: true });
					// and another connection of the same account has its own budget
					const other = await open(account);
					try {
						const other_room = room('open:');
						await join(other, { room_id: other_room });
						assert.strictEqual(
							await call(other, 'room_send', { room_id: other_room, to: null, payload }),
							null
						);
					} finally {
						await other.close();
					}
				} finally {
					await ws.close();
				}
			}
		);

		test_if(
			enabled,
			'an API token socket is refused a join and a watch, and still leaves and unwatches',
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const ws = await open_token(account);
				try {
					const room_id = room('open:');
					for (const method of ['room_join', 'room_watch']) {
						assert_refusal(
							await refused(ws, method, { room_id }),
							JSONRPC_ERROR_CODES.forbidden,
							ERROR_CREDENTIAL_TYPE_REQUIRED,
							`${method} over a token`
						);
					}
					// what acts only on the connection's own seats and watches still answers
					assert.deepStrictEqual(await call(ws, 'room_leave', { room_id }), { left: false });
					assert.deepStrictEqual(await call(ws, 'room_unwatch', { room_id }), {
						unwatched: false
					});
					// a session socket of the same account is admitted
					const session = await open(account);
					try {
						await join(session, { room_id });
					} finally {
						await session.close();
					}
				} finally {
					await ws.close();
				}
			}
		);
	});

	describe('rooms in flight (cross-process)', () => {
		/** One eviction landing while a join is parked: its target, and what it reaches. */
		interface InFlightEvictCase {
			readonly label: string;
			readonly prefix: (scope: string) => string;
			readonly target: (ids: { actor_id: string; room_id: string; scope: string }) => unknown;
			readonly counts: { seats: number; watches: number; pending: number };
			/** What the room's watcher hears: its watch ended by the same eviction, or nothing. */
			readonly watcher_hears: (room_id: string) => Array<RoomEvent>;
		}
		const in_flight_evict_cases: Array<InFlightEvictCase> = [
			{
				label: 'an actor eviction refuses the parked join',
				prefix: () => 'open:',
				target: ({ actor_id }) => ({ kind: 'actor', actor_id }),
				counts: { seats: 0, watches: 0, pending: 1 },
				watcher_hears: () => []
			},
			{
				label: 'an actor-in-room eviction refuses the parked join of that room',
				prefix: () => 'open:',
				target: ({ actor_id, room_id }) => ({ kind: 'actor_in_room', actor_id, room_id }),
				counts: { seats: 0, watches: 0, pending: 1 },
				watcher_hears: () => []
			},
			{
				label: "a scope eviction marks the parked join, which its verdict's scope then refuses",
				prefix: (scope) => `scoped:${scope}:`,
				target: ({ scope }) => ({ kind: 'scope', scope }),
				counts: { seats: 0, watches: 1, pending: 1 },
				watcher_hears: (room_id) => [watch_ended(room_id, 'removed')]
			}
		];
		for (const { label, prefix, target, counts, watcher_hears } of in_flight_evict_cases) {
			test_if(enabled, `${label}: room_not_found, and no one hears a join`, async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const joiner = await open(account);
				const watcher = await open(await fixture.create_account());
				const clients = [joiner, watcher];
				try {
					const scope = `sc${++next_room}`;
					const { gate, room_id } = gated_room(prefix(scope));
					await through_gate(fixture, gate, watcher, 'room_watch', { room_id });
					const joining = begin(joiner, 'room_join', { room_id });
					assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
					assert.deepStrictEqual(
						await backdoor(fixture, '_testing_room_evict', {
							target: target({ actor_id: account.actor.id, room_id, scope }),
							reason: 'removed'
						}),
						counts
					);
					assert.deepStrictEqual(await gate_release(fixture, gate), { released: 1 });
					const answer = await joining;
					assert.ok(answer.error, `the join was seated: ${JSON.stringify(answer)}`);
					assert_refusal(
						answer.error,
						JSONRPC_ERROR_CODES.not_found,
						ERROR_ROOM_NOT_FOUND,
						'a join evicted in flight'
					);
					await flush(clients);
					assert.deepStrictEqual(events(watcher, room_id), watcher_hears(room_id));
					// a join refused in flight was never seated, so it is told nothing
					assert.deepStrictEqual(events(joiner, room_id), []);
				} finally {
					await close_all(clients);
				}
			});
		}

		test_if(
			enabled,
			'a leave on the socket while its join is parked supersedes the join',
			async () => {
				const fixture = await setup_test();
				const ws = await open(await fixture.create_account());
				const watcher = await open(await fixture.create_account());
				const clients = [ws, watcher];
				try {
					const { gate, room_id } = gated_room('open:');
					await through_gate(fixture, gate, watcher, 'room_watch', { room_id });
					const joining = begin(ws, 'room_join', { room_id });
					assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
					// the socket's requests run concurrently: the leave answers while the
					// join is parked, and counts the join it refused as left
					assert.deepStrictEqual(await call(ws, 'room_leave', { room_id }), { left: true });
					assert.deepStrictEqual(await gate_release(fixture, gate), { released: 1 });
					const answer = await joining;
					assert.ok(answer.error, `the join was seated: ${JSON.stringify(answer)}`);
					assert_refusal(
						answer.error,
						JSONRPC_ERROR_CODES.conflict,
						ERROR_ROOM_JOIN_SUPERSEDED,
						'a join superseded in flight'
					);
					await flush(clients);
					assert.deepStrictEqual(events(watcher, room_id), []);
					assert.deepStrictEqual(events(ws, room_id), []);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'the newest admitted join wins: a parked join admitted last moves the seat taken meanwhile',
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const s1 = await open(account);
				const s2 = await open(account);
				const watcher = await open(await fixture.create_account());
				const clients = [s1, s2, watcher];
				try {
					const { gate, room_id: parked_room } = gated_room('open:');
					const other_room = room('open:');
					await through_gate(fixture, gate, watcher, 'room_watch', { room_id: parked_room });
					await call(watcher, 'room_watch', { room_id: other_room });
					const joining = begin(s1, 'room_join', { room_id: parked_room });
					assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
					// sent after s1's join, admitted before it
					const m2 = (await join(s2, { room_id: other_room })).member_id;
					assert.deepStrictEqual(await gate_release(fixture, gate), { released: 1 });
					const answer = await joining;
					assert.ok(answer.result, `the parked join was refused: ${JSON.stringify(answer)}`);
					const m1 = (answer.result as RoomJoinOutput).member_id;
					await flush(clients);
					// the seat admitted first is the one moved, told where
					assert.deepStrictEqual(events(s2, other_room), [
						seat_lost(other_room, m2, 'moved', parked_room)
					]);
					assert.deepStrictEqual(events(s1, parked_room), []);
					assert.deepStrictEqual(events(watcher, other_room), [
						member_joined(other_room, 1, member_of(account.actor.id, m2)),
						member_left(other_room, 2, m2)
					]);
					assert.deepStrictEqual(events(watcher, parked_room), [
						member_joined(parked_room, 1, member_of(account.actor.id, m1))
					]);
				} finally {
					await close_all(clients);
				}
			}
		);

		test_if(enabled, 'a socket closing while its join is parked seats no one', async () => {
			const fixture = await setup_test();
			const joiner = await open(await fixture.create_account());
			const watcher = await open(await fixture.create_account());
			const late_account = await fixture.create_account();
			const late = await open(late_account);
			const clients = [joiner, watcher, late];
			try {
				const { gate, room_id } = gated_room('open:');
				await through_gate(fixture, gate, watcher, 'room_watch', { room_id });
				// its answer never comes: its socket is gone first
				void begin(joiner, 'room_join', { room_id }).catch(() => undefined);
				assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
				await joiner.close();
				// a Rust join's request is dropped with its socket and stops counting as
				// parked, where a TS one stays parked until released and its admit then
				// refuses: the count isn't read
				await gate_release(fixture, gate);
				await flush([watcher]);
				assert.deepStrictEqual(events(watcher, room_id), []);
				// a join through the gate after it finds the room empty
				const joined = await through_gate<RoomJoinOutput>(fixture, gate, late, 'room_join', {
					room_id
				});
				const member = member_of(late_account.actor.id, joined.member_id);
				assert.strictEqual(joined.seq, 1);
				assert.deepStrictEqual(joined.members, [member]);
				await flush([watcher]);
				assert.deepStrictEqual(events(watcher, room_id), [member_joined(room_id, 1, member)]);
			} finally {
				await close_all(clients);
			}
		});
	});

	/**
	 * A `RoomClient` over the harness's sockets, through `create_room_rpc`: the
	 * socket it sends on is swapped by hand (`socket`, `connect`), `pump`
	 * delivers the notifications the socket has received, in order, to the
	 * client's `receive`, and an answer delivers every notification ahead of
	 * it first, as a browser socket's frames arrive. Nothing follows the
	 * connection on its own (`$effect.root` is a no-op off the browser), so
	 * `connect` and `drop` call `sync_connection` by hand.
	 */
	class SocketRooms {
		socket: WsClient | null = null;
		readonly client: RoomClient;
		#cursor = 0;

		constructor() {
			this.client = new RoomClient(create_room_rpc(to_room_rpc_socket(this)));
		}

		/** Deliver every notification the current socket has received. */
		pump(): void {
			const socket = this.socket;
			if (socket) this.#deliver(socket, socket.messages.length);
		}

		/** Send on `socket` from now on, and let the client see the new connection. */
		connect(socket: WsClient): void {
			this.socket = socket;
			this.#cursor = 0;
			this.client.sync_connection();
		}

		/** Deliver what the socket heard, close it, and let the client see it gone. */
		async drop(): Promise<void> {
			this.pump();
			await this.socket?.close();
			this.client.sync_connection();
		}

		#deliver(socket: WsClient, end: number): void {
			const messages = socket.messages;
			while (this.#cursor < end) {
				const frame = messages[this.#cursor++] as {
					method?: unknown;
					id?: unknown;
					params?: unknown;
				};
				if (typeof frame.method === 'string' && frame.id === undefined) {
					this.client.receive(frame.method, frame.params);
				}
			}
		}

		/**
		 * Send a room verb on the current socket and read its answer, delivering
		 * the notifications ahead of it first; a refusal throws as the browser
		 * socket's `request` does.
		 */
		async request(method: string, params: unknown): Promise<unknown> {
			const socket = this.socket;
			if (socket === null || socket.close_code !== null) {
				throw new ThrownJsonrpcError(JSONRPC_ERROR_CODES.service_unavailable, 'the socket is down');
			}
			const id = `room_client_${++next_id}`;
			await socket.send({ jsonrpc: '2.0', id, method, params });
			const is_answer = is_response_for(id);
			await Promise.race([socket.wait_for(is_answer, WAIT_MS), socket.wait_for_close(WAIT_MS)]);
			const index = socket.messages.findIndex(is_answer);
			if (index === -1) {
				throw new ThrownJsonrpcError(JSONRPC_ERROR_CODES.service_unavailable, 'the socket closed');
			}
			if (socket === this.socket) this.#deliver(socket, index + 1);
			const frame = socket.messages[index] as { result?: unknown; error?: RoomRefusal };
			if (frame.error) {
				throw new ThrownJsonrpcError(
					frame.error.code as never,
					frame.error.message,
					frame.error.data
				);
			}
			return frame.result;
		}
	}

	/** The socket `create_room_rpc` reads: `rooms`' current one, open or not. */
	const to_room_rpc_socket = (rooms: SocketRooms): RoomRpcSocket => ({
		get connected() {
			return rooms.socket !== null && rooms.socket.close_code === null;
		},
		get ws() {
			return rooms.socket;
		},
		request: (method, params) => rooms.request(method, params)
	});

	/** Every event a room's listener heard, by name, in order. */
	const listen = (
		rooms: SocketRooms,
		room_id: string
	): Array<[name: keyof RoomListener, ...args: Array<unknown>]> => {
		const heard_events: Array<[name: keyof RoomListener, ...args: Array<unknown>]> = [];
		rooms.client.room(room_id).add_listener({
			seated: (seat, detail) => heard_events.push(['seated', seat.member_id, detail]),
			unseated: (seat, reason) => heard_events.push(['unseated', seat.member_id, reason]),
			rejoin_refused: (error) => heard_events.push(['rejoin_refused', error.data]),
			member_joined: (member) => heard_events.push(['member_joined', member.member_id]),
			member_left: (member_id) => heard_events.push(['member_left', member_id])
		});
		return heard_events;
	};

	/** Wait until `done` holds, pumping the client's socket, failing after `WAIT_MS`. */
	const until = async (rooms: SocketRooms, done: () => boolean, what: string): Promise<void> => {
		const end = Date.now() + WAIT_MS;
		for (;;) {
			rooms.pump();
			if (done()) return;
			if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};

	describe('RoomClient over the socket (cross-process)', () => {
		test_if(
			enabled,
			'a seat lost to a disconnect is rejoined on the next connection, under a new id',
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const peer = await open(await fixture.create_account());
				const rooms = new SocketRooms();
				const clients = [peer];
				try {
					const room_id = room('open:');
					const peer_id = (await join(peer, { room_id })).member_id;
					const s1 = await open(account);
					clients.push(s1);
					rooms.connect(s1);
					const heard_events = listen(rooms, room_id);
					const state = rooms.client.room(room_id);
					const joined = await state.join();
					assert.ok(joined.ok, JSON.stringify(joined));
					const m1 = joined.value.member_id;
					assert.deepStrictEqual(
						state.members.map((m) => m.member_id),
						[peer_id, m1]
					);

					await rooms.drop();
					assert.strictEqual(state.seat_status, 'rejoining');
					assert.strictEqual(state.rejoin_of, m1);
					// the server released the seat with its socket
					await heard(peer, 'room_member_left');

					const s2 = await open(account);
					clients.push(s2);
					rooms.connect(s2);
					await until(rooms, () => state.seat !== null, 'the rejoin');
					const m2 = state.seat!.member_id;
					assert.notStrictEqual(m2, m1, 'a rejoin seats a fresh id');
					assert.strictEqual(state.seat_status, 'joined');
					assert.strictEqual(state.join_error, null);
					assert.deepStrictEqual(
						state.members.map((m) => m.member_id),
						[peer_id, m2]
					);
					assert.deepStrictEqual(heard_events, [
						['seated', m1, { rejoined: false }],
						['unseated', m1, 'disconnected'],
						['seated', m2, { rejoined: true }]
					]);
					// the room heard the old seat leave, then the rejoined one join
					await flush([peer]);
					assert.deepStrictEqual(events(peer, room_id), [
						member_joined(room_id, 2, member_of(account.actor.id, m1)),
						member_left(room_id, 3, m1),
						member_joined(room_id, 4, member_of(account.actor.id, m2))
					]);
				} finally {
					await rooms.client.dispose();
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'a rejoin refused as moved gives the seat up, the newer seat untouched',
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const s1 = await open(account);
				const elsewhere = await open(account);
				const rooms = new SocketRooms();
				const clients = [s1, elsewhere];
				try {
					const room_id = room('open:');
					const other_room = room('open:');
					rooms.connect(s1);
					const heard_events = listen(rooms, room_id);
					const state = rooms.client.room(room_id);
					const joined = await state.join();
					assert.ok(joined.ok, JSON.stringify(joined));
					const m1 = joined.value.member_id;

					await rooms.drop();
					// while the client is down, its actor sits elsewhere
					const m2 = (await join(elsewhere, { room_id: other_room })).member_id;

					const s2 = await open(account);
					clients.push(s2);
					rooms.connect(s2);
					await until(rooms, () => state.seat_status === 'idle', 'the refused rejoin');
					assert.strictEqual(state.seat, null);
					assert.strictEqual(state.rejoin_of, null);
					assert.strictEqual(state.join_error?.code, JSONRPC_ERROR_CODES.conflict);
					assert.deepStrictEqual(state.join_error?.data, { reason: ERROR_ROOM_SEAT_MOVED });
					assert.deepStrictEqual(state.ended, { reason: 'moved', moved_to: null });
					assert.deepStrictEqual(heard_events, [
						['seated', m1, { rejoined: false }],
						['unseated', m1, 'disconnected'],
						['rejoin_refused', { reason: ERROR_ROOM_SEAT_MOVED }]
					]);
					await flush([elsewhere]);
					assert.deepStrictEqual(events(elsewhere, other_room), []);
					assert.deepStrictEqual(
						(await call<RoomOccupancy>(elsewhere, 'room_watch', { room_id: other_room })).members,
						[member_of(account.actor.id, m2)]
					);
				} finally {
					await rooms.client.dispose();
					await close_all(clients);
				}
			}
		);

		test_if(
			enabled,
			'a parked join admitted after a newer one stands, and the newer seat hears it moved',
			async () => {
				const fixture = await setup_test();
				const account = await fixture.create_account();
				const s1 = await open(account);
				const s2 = await open(account);
				const rooms = new SocketRooms();
				const others = new SocketRooms();
				const clients = [s1, s2];
				try {
					const { gate, room_id } = gated_room('open:');
					const other_room = room('open:');
					rooms.connect(s1);
					others.connect(s2);
					const heard_events = listen(rooms, room_id);
					const other_events = listen(others, other_room);
					const state = rooms.client.room(room_id);
					const other_state = others.client.room(other_room);
					const joining = state.join();
					assert.deepStrictEqual(await gate_wait(fixture, gate), { parked: 1 });
					const other_joined = await other_state.join();
					assert.ok(other_joined.ok, JSON.stringify(other_joined));
					const m2 = other_joined.value.member_id;
					assert.deepStrictEqual(await gate_release(fixture, gate), { released: 1 });
					const joined = await joining;
					assert.ok(joined.ok, JSON.stringify(joined));
					const m1 = joined.value.member_id;
					await until(others, () => other_state.seat === null, 'the newer seat moved');
					assert.deepStrictEqual(other_state.ended, { reason: 'moved', moved_to: room_id });
					assert.deepStrictEqual(other_events, [
						['seated', m2, { rejoined: false }],
						['unseated', m2, 'moved']
					]);
					await flush([s1]);
					rooms.pump();
					assert.strictEqual(state.seat?.member_id, m1);
					assert.deepStrictEqual(heard_events, [['seated', m1, { rejoined: false }]]);
				} finally {
					await rooms.client.dispose();
					await others.client.dispose();
					await close_all(clients);
				}
			}
		);
	});
};
