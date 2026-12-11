/**
 * Tests for the room verbs (`actions/room_actions.ts`): the per-connection
 * limiter, the limiter-against-registry check, each refusal's code and
 * reason, and the join's two phases around the authorizer — a socket closing
 * or a client cancelling mid-authorizer seats no one, as the Rust twin's
 * dropped request future seats no one.
 *
 * The handlers are driven directly, with a hand-built context: a real
 * `ConnectionRegistry` holding fake sockets, and an authorizer the case
 * holds open.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import {
	DEFAULT_ROOM_RATE_LIMIT,
	RoomRateLimiter,
	check_room_limits,
	create_room_actions,
	to_room_jsonrpc_error,
	type RoomActionsOptions,
	type RoomAuthorize,
	type RoomVerdict,
	type RoomWatchAuthorize,
	type RoomWatchAuthorizeInput,
	queue_room_evict,
	queue_room_withdraw,
	watch_rooms
} from '#lib/actions/room_actions.ts';
import {
	DEFAULT_ROOM_MAX_PAYLOAD_BYTES,
	JSON_ESCAPE_MAX_EXPANSION,
	all_room_action_specs,
	to_room_action_specs
} from '#lib/actions/room_action_specs.ts';
import {
	RoomRegistry,
	type RoomError,
	type RoomRegistryOptions
} from '#lib/actions/room_registry.ts';
import type { ActionActorContext, ActionContext } from '#lib/actions/action_types.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import { dispatch_with_post_commit_rollback } from '#lib/http/pending_effects.ts';
import { TransactionCommitError } from '#lib/db/db.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';
import { create_fake_ws } from '#lib/testing/ws_round_trip.ts';
import { create_test_identity } from './connection_identity_helpers.ts';

describe('RoomRateLimiter', () => {
	const options = { max_requests: 3, max_bytes: 100, window_ms: 1000 };

	test('the request budget bursts, then refills over its window', () => {
		let now = 0;
		const limiter = new RoomRateLimiter(options, () => now);
		const id = create_uuid();
		for (let i = 0; i < 3; i++) assert.ok(limiter.charge(id, 0).ok);
		const refused = limiter.charge(id, 0);
		assert.deepStrictEqual(refused, { ok: false, retry_after: 1 });
		now += 1000 / 3;
		assert.ok(limiter.charge(id, 0).ok, 'one request refilled');
		assert.notOk(limiter.charge(id, 0).ok);
		// another connection has its own budget
		assert.ok(limiter.charge(create_uuid(), 0).ok);
	});

	test('the byte budget refuses without spending', () => {
		let now = 0;
		const limiter = new RoomRateLimiter(options, () => now);
		const id = create_uuid();
		assert.ok(limiter.charge(id, 60).ok);
		assert.notOk(limiter.charge(id, 60).ok, 'over the bytes left');
		// the refusal spent neither budget: two requests of 20 bytes still fit
		assert.ok(limiter.charge(id, 20).ok);
		assert.ok(limiter.charge(id, 20).ok);
		assert.notOk(limiter.charge(id, 0).ok, 'the request budget is spent');
		// a charge past the whole bucket waits a window
		now += 5000;
		assert.deepStrictEqual(limiter.charge(id, 101), { ok: false, retry_after: 1 });
		const slow = new RoomRateLimiter({ max_requests: 10, max_bytes: 100, window_ms: 10_000 });
		assert.ok(slow.charge(id, 100).ok);
		assert.deepStrictEqual(slow.charge(id, 50), { ok: false, retry_after: 5 });
	});

	test('full buckets are forgotten as the map grows', () => {
		let now = 0;
		const limiter = new RoomRateLimiter(options, () => now);
		for (let i = 0; i < 64; i++) limiter.charge(create_uuid(), 1);
		assert.strictEqual(limiter.tracked(), 64);
		now += 10_000;
		limiter.charge(create_uuid(), 1);
		assert.strictEqual(limiter.tracked(), 1, 'the refilled ones swept');
	});

	test('a budget out of range throws', () => {
		assert.throws(() => new RoomRateLimiter({ ...options, max_requests: -1 }));
		assert.throws(() => new RoomRateLimiter({ ...options, max_bytes: 1.5 }));
		assert.throws(() => new RoomRateLimiter({ ...options, window_ms: 0 }));
	});
});

describe('check_room_limits', () => {
	const registry = new RoomRegistry(new ConnectionRegistry({ log: null })).options;
	const worst = (bytes: number): number => bytes * JSON_ESCAPE_MAX_EXPANSION;

	test('refuses a limiter below the registry bounds', () => {
		assert.isNull(check_room_limits(registry, DEFAULT_ROOM_RATE_LIMIT), 'the defaults fit');
		const at = (max_bytes: number) => ({ ...DEFAULT_ROOM_RATE_LIMIT, max_bytes });
		assert.isNull(check_room_limits(registry, at(worst(registry.max_payload_bytes))));
		assert.deepStrictEqual(check_room_limits(registry, at(worst(registry.max_payload_bytes) - 1)), {
			kind: 'byte_budget_below_bound',
			bound: 'payload',
			charge: worst(DEFAULT_ROOM_MAX_PAYLOAD_BYTES),
			max_bytes: worst(DEFAULT_ROOM_MAX_PAYLOAD_BYTES) - 1
		});
		const big_state = { ...registry, max_payload_bytes: 10, max_state_bytes: 100 };
		assert.strictEqual(check_room_limits(big_state, at(599))?.kind, 'byte_budget_below_bound');
		assert.deepStrictEqual(
			check_room_limits(registry, { ...DEFAULT_ROOM_RATE_LIMIT, max_requests: 0 }),
			{ kind: 'no_request_budget' }
		);
	});

	test('create_room_actions runs the check', () => {
		assert.throws(
			() =>
				create_room_actions(
					{
						registry: new RoomRegistry(new ConnectionRegistry({ log: null })),
						authorize: { authorize: () => ({ allow: false }) },
						limiter: new RoomRateLimiter({ ...DEFAULT_ROOM_RATE_LIMIT, max_bytes: 1024 })
					},
					{ admit_credential_types: null }
				),
			/max_bytes \(1024\)/
		);
	});
});

describe('to_room_jsonrpc_error', () => {
	test('each refusal names its code and reason', () => {
		const answer = (error: RoomError) => {
			const thrown = to_room_jsonrpc_error(error);
			return [thrown.code, (thrown.data as { reason?: string } | undefined)?.reason];
		};
		const { not_found, conflict, invalid_params, request_cancelled } = JSONRPC_ERROR_CODES;
		assert.deepStrictEqual(answer('evicted'), [not_found, 'room_not_found']);
		assert.deepStrictEqual(answer('connection_closed'), [request_cancelled, undefined]);
		assert.deepStrictEqual(answer('full'), [conflict, 'room_full']);
		assert.deepStrictEqual(answer('join_superseded'), [conflict, 'room_join_superseded']);
		assert.deepStrictEqual(answer('seat_moved'), [conflict, 'room_seat_moved']);
		assert.deepStrictEqual(answer('not_joined'), [conflict, 'room_not_joined']);
		assert.deepStrictEqual(answer('member_not_found'), [not_found, 'room_member_not_found']);
		assert.deepStrictEqual(answer('payload_too_large'), [invalid_params, 'room_payload_too_large']);
		assert.deepStrictEqual(answer('state_too_large'), [invalid_params, 'room_state_too_large']);
		assert.deepStrictEqual(answer('watch_limit'), [conflict, 'room_watch_limit']);
	});
});

/** An authorizer each call of which the case releases with a verdict. */
const create_held_authorize = () => {
	const held: Array<{ room_id: string; release: (verdict: RoomVerdict) => void }> = [];
	const authorize: RoomAuthorize = {
		authorize: (input) =>
			new Promise<RoomVerdict>((resolve) => held.push({ room_id: input.room_id, release: resolve }))
	};
	return { authorize, held };
};

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('the room verbs around the authorizer', () => {
	const setup = (
		authorize: RoomAuthorize,
		registry_options: RoomRegistryOptions = {},
		options: RoomActionsOptions = {
			join_extra: ({ member_id }) => ({ member: member_id }),
			admit_credential_types: null
		}
	) => {
		const connections = new ConnectionRegistry({ log: null });
		const registry = new RoomRegistry(connections, registry_options);
		const actions = create_room_actions({ registry, authorize, limiter: null }, options);
		const by_method = new Map(actions.map((action) => [action.spec.method, action]));
		const connect = () => {
			const controller = new AbortController();
			const id = connections.add_connection(
				create_fake_ws().ws,
				create_test_identity({ account_id: create_uuid() }),
				controller
			);
			return { id, controller };
		};
		/** Call `method` as `actor` on `connection_id`, with the request's own signal. */
		const run = (
			method: string,
			input: unknown,
			connection: { id: Uuid | undefined; signal: AbortSignal },
			actor: Uuid = create_uuid()
		): Promise<unknown> => {
			const ctx = {
				auth: {
					account: { id: create_uuid() },
					actor: { id: actor },
					role_grants: []
				},
				connection_id: connection.id,
				db: {},
				signal: connection.signal
			} as unknown as ActionContext;
			// a sync throw rejects, as the dispatcher reads it
			return new Promise((resolve) => resolve(by_method.get(method)!.handler(input, ctx)));
		};
		return { registry, connect, run };
	};

	const assert_thrown = async (promise: Promise<unknown>, code: number, reason?: string) => {
		try {
			await promise;
		} catch (error) {
			assert.instanceOf(error, ThrownJsonrpcError);
			assert.strictEqual(error.code, code);
			assert.strictEqual((error.data as { reason?: string } | undefined)?.reason, reason);
			return;
		}
		assert.fail('expected a refusal');
	};

	test('an allowed join answers the seat and the extra; a denied one is room_not_found', async () => {
		const { authorize, held } = create_held_authorize();
		const { registry, connect, run } = setup(authorize);
		const a = connect();
		const joined = run('room_join', { room_id: 'line' }, { id: a.id, signal: a.controller.signal });
		await settle();
		held.shift()!.release({ allow: true, scope: 'g1' });
		const output = (await joined) as { member_id: string; extra: unknown };
		assert.deepStrictEqual(output.extra, { member: output.member_id });
		assert.strictEqual(registry.occupancy('line')?.members.length, 1);

		const denied = run(
			'room_watch',
			{ room_id: 'closed' },
			{ id: a.id, signal: a.controller.signal }
		);
		await settle();
		held.shift()!.release({ allow: false });
		await assert_thrown(denied, JSONRPC_ERROR_CODES.not_found, 'room_not_found');
	});

	test('a socket closed mid-authorizer leaves no seat', async () => {
		const { authorize, held } = create_held_authorize();
		const { registry, connect, run } = setup(authorize);
		const a = connect();
		const joined = run('room_join', { room_id: 'line' }, { id: a.id, signal: a.controller.signal });
		await settle();
		a.controller.abort();
		await settle();
		held.shift()!.release({ allow: true });
		await assert_thrown(joined, JSONRPC_ERROR_CODES.request_cancelled);
		assert.isNull(registry.occupancy('line'));
	});

	test('a cancelled join is not seated, and its socket stays', async () => {
		const { authorize, held } = create_held_authorize();
		const { registry, connect, run } = setup(authorize);
		const a = connect();
		const request = new AbortController();
		const joined = run(
			'room_join',
			{ room_id: 'line' },
			{ id: a.id, signal: AbortSignal.any([a.controller.signal, request.signal]) }
		);
		await settle();
		request.abort();
		held.shift()!.release({ allow: true });
		await assert_thrown(joined, JSONRPC_ERROR_CODES.request_cancelled);
		assert.isNull(registry.occupancy('line'));
		// the join in flight is gone: an eviction reaches nothing
		assert.strictEqual(registry.evict({ kind: 'room', room_id: 'line' }, 'removed').pending, 0);
	});

	test('a join_extra answering nothing puts extra: null on the wire', async () => {
		const { connect, run } = setup(
			{ authorize: () => ({ allow: true }) },
			{},
			{
				join_extra: () => undefined,
				admit_credential_types: null
			}
		);
		const a = connect();
		const output = (await run(
			'room_join',
			{ room_id: 'line' },
			{ id: a.id, signal: a.controller.signal }
		)) as Record<string, unknown>;
		assert.ok('extra' in output);
		assert.isNull(output.extra);
		// and without a hook
		const bare = setup(
			{ authorize: () => ({ allow: true }) },
			{},
			{ admit_credential_types: null }
		);
		const b = bare.connect();
		const bare_output = (await bare.run(
			'room_join',
			{ room_id: 'line' },
			{ id: b.id, signal: b.controller.signal }
		)) as Record<string, unknown>;
		assert.isNull(bare_output.extra);
	});

	test('a cancelled watch is not admitted', async () => {
		const { authorize, held } = create_held_authorize();
		const { registry, connect, run } = setup(authorize);
		const a = connect();
		const request = new AbortController();
		const watched = run(
			'room_watch',
			{ room_id: 'line' },
			{ id: a.id, signal: AbortSignal.any([a.controller.signal, request.signal]) }
		);
		await settle();
		request.abort();
		held.shift()!.release({ allow: true });
		await assert_thrown(watched, JSONRPC_ERROR_CODES.request_cancelled);
		assert.isNull(registry.occupancy('line'), 'no watch was recorded');
	});

	test('a rejoin of a moved seat answers room_seat_moved before the authorizer runs', async () => {
		// the authorizer would deny it: the reserve refuses first, so the client
		// learns its seat moved rather than that the room is gone
		let calls = 0;
		const { connect, run } = setup(
			{
				authorize: () => {
					calls++;
					return calls <= 2 ? { allow: true } : { allow: false };
				}
			},
			{ exclusive: true }
		);
		const actor = create_uuid();
		const first = connect();
		const second = connect();
		const { member_id } = (await run(
			'room_join',
			{ room_id: 'line' },
			{ id: first.id, signal: first.controller.signal },
			actor
		)) as { member_id: string };
		// the actor's join elsewhere moves the seat
		await run(
			'room_join',
			{ room_id: 'other' },
			{ id: second.id, signal: second.controller.signal },
			actor
		);
		await assert_thrown(
			run(
				'room_join',
				{ room_id: 'line', rejoin_of: member_id },
				{ id: first.id, signal: first.controller.signal },
				actor
			),
			JSONRPC_ERROR_CODES.conflict,
			'room_seat_moved'
		);
		assert.strictEqual(calls, 2, 'the authorizer never ran for the rejoin');
	});

	test('a throwing authorizer withdraws the join', async () => {
		const { registry, connect, run } = setup({
			authorize: () => {
				throw new Error('query failed');
			}
		});
		const a = connect();
		try {
			await run('room_join', { room_id: 'line' }, { id: a.id, signal: a.controller.signal });
			assert.fail('expected the throw');
		} catch (error) {
			assert.match(String(error), /query failed/);
		}
		assert.strictEqual(registry.evict({ kind: 'room', room_id: 'line' }, 'removed').pending, 0);
	});

	test('a leave supersedes a join held in the authorizer', async () => {
		const { authorize, held } = create_held_authorize();
		const { registry, connect, run } = setup(authorize);
		const a = connect();
		const actor = create_uuid();
		const connection = { id: a.id, signal: a.controller.signal };
		const joined = run('room_join', { room_id: 'line' }, connection, actor);
		await settle();
		assert.deepStrictEqual(await run('room_leave', { room_id: 'line' }, connection, actor), {
			left: true
		});
		held.shift()!.release({ allow: true });
		await assert_thrown(joined, JSONRPC_ERROR_CODES.conflict, 'room_join_superseded');
		assert.isNull(registry.occupancy('line'));
	});

	test('an eviction landing mid-authorizer wins', async () => {
		const { authorize, held } = create_held_authorize();
		const { registry, connect, run } = setup(authorize);
		const a = connect();
		const actor = create_uuid();
		const joined = run(
			'room_join',
			{ room_id: 'line' },
			{ id: a.id, signal: a.controller.signal },
			actor
		);
		await settle();
		assert.strictEqual(registry.evict({ kind: 'actor', actor_id: actor }, 'removed').pending, 1);
		held.shift()!.release({ allow: true });
		await assert_thrown(joined, JSONRPC_ERROR_CODES.not_found, 'room_not_found');
	});

	test('without a connection the verbs answer method_not_found', async () => {
		const { connect, run } = setup({ authorize: () => ({ allow: true }) });
		connect();
		await assert_thrown(
			run(
				'room_send',
				{ room_id: 'line', to: null, payload: 'x' },
				{
					id: undefined,
					signal: new AbortController().signal
				}
			),
			JSONRPC_ERROR_CODES.method_not_found
		);
	});

	test('the limiter charges joins, sends, and state sets, not watches or leaves', async () => {
		const connections = new ConnectionRegistry({ log: null });
		const registry = new RoomRegistry(connections);
		const limiter = new RoomRateLimiter(
			{ max_requests: 2, max_bytes: DEFAULT_ROOM_RATE_LIMIT.max_bytes, window_ms: 60_000 },
			() => 0
		);
		const actions = create_room_actions(
			{
				registry,
				authorize: { authorize: () => ({ allow: true }) },
				limiter
			},
			{ admit_credential_types: null }
		);
		const handler = (method: string) => actions.find((a) => a.spec.method === method)!.handler;
		const controller = new AbortController();
		const id = connections.add_connection(
			create_fake_ws().ws,
			create_test_identity({ account_id: create_uuid() }),
			controller
		);
		const ctx = {
			auth: { account: { id: create_uuid() }, actor: { id: create_uuid() }, role_grants: [] },
			connection_id: id,
			db: {},
			signal: controller.signal
		} as unknown as ActionContext;
		await handler('room_join')({ room_id: 'line' }, ctx);
		await handler('room_send')({ room_id: 'line', to: null, payload: 'p' }, ctx);
		await handler('room_watch')({ room_id: 'w' }, ctx);
		await handler('room_unwatch')({ room_id: 'w' }, ctx);
		await handler('room_leave')({ room_id: 'line' }, ctx);
		await assert_thrown(
			Promise.resolve().then(() => handler('room_state_set')({ room_id: 'line', state: 's' }, ctx)),
			JSONRPC_ERROR_CODES.rate_limited
		);
	});
});

describe('watch_rooms', () => {
	/** A batch authorizer the case holds open, deciding by each room id's prefix: `ok:<scope>:…` allowed under `<scope>`, anything else denied. */
	const create_batch_authorize = () => {
		const reads: Array<RoomWatchAuthorizeInput> = [];
		let release: (() => void) | null = null;
		let hold = false;
		const authorize: RoomWatchAuthorize = {
			authorize_watches: async (input) => {
				reads.push(input);
				if (hold) await new Promise<void>((resolve) => (release = resolve));
				return input.room_ids.map((room_id): RoomVerdict => {
					const scope = /^ok:([^:]*)/.exec(room_id)?.[1];
					return scope === undefined ? { allow: false } : { allow: true, scope };
				});
			}
		};
		return {
			authorize,
			reads,
			hold: () => {
				hold = true;
			},
			release: () => release?.()
		};
	};

	const setup = (registry_options: RoomRegistryOptions = {}) => {
		const connections = new ConnectionRegistry({ log: null });
		const registry = new RoomRegistry(connections, registry_options);
		const batch = create_batch_authorize();
		const controller = new AbortController();
		const request = new AbortController();
		const id = connections.add_connection(
			create_fake_ws().ws,
			create_test_identity({ account_id: create_uuid() }),
			controller
		);
		const ctx = {
			auth: { account: { id: create_uuid() }, actor: { id: create_uuid() }, role_grants: [] },
			connection_id: id,
			db: {},
			signal: AbortSignal.any([controller.signal, request.signal])
		} as unknown as ActionActorContext;
		const watch = (room_ids: Array<string>) =>
			watch_rooms(ctx, 'test_watch_rooms', { registry, authorize: batch.authorize }, room_ids);
		return { registry, batch, ctx, request, watch };
	};

	const rooms_of = (watched: Array<{ room_id: string } | null>) =>
		watched.map((o) => o?.room_id ?? null);

	test('the allowed rooms are watched, in order, with one read', async () => {
		const { registry, batch, watch } = setup();
		const watched = await watch(['ok:g1:a', 'closed:b', 'ok:g2:c', 'ok:g1:a']);
		assert.deepStrictEqual(rooms_of(watched), ['ok:g1:a', null, 'ok:g2:c', 'ok:g1:a']);
		assert.strictEqual(batch.reads.length, 1);
		assert.isNull(registry.occupancy('closed:b'));
		assert.isNotNull(registry.occupancy('ok:g2:c'));
		assert.deepStrictEqual(await watch([]), []);
		assert.strictEqual(batch.reads.length, 1, 'an empty batch reads nothing');
	});

	test('a batch past the watch bound watches none, before the read', async () => {
		const { registry, batch, watch } = setup({ max_watches_per_connection: 2 });
		try {
			await watch(['ok:g1:x', 'ok:g1:y', 'ok:g1:z']);
			assert.fail('expected a refusal');
		} catch (error) {
			assert.instanceOf(error, ThrownJsonrpcError);
			assert.strictEqual((error.data as { reason?: string }).reason, 'room_watch_limit');
		}
		assert.strictEqual(batch.reads.length, 0);
		assert.isNull(registry.occupancy('ok:g1:x'));
	});

	test('an eviction landing mid-read leaves its room out', async () => {
		const { registry, batch, watch } = setup();
		batch.hold();
		const watching = watch(['ok:g1:x', 'ok:g2:y']);
		await settle();
		assert.strictEqual(registry.evict({ kind: 'scope', scope: 'g1' }, 'removed').pending, 2);
		batch.release();
		assert.deepStrictEqual(rooms_of(await watching), [null, 'ok:g2:y']);
		assert.isNull(registry.occupancy('ok:g1:x'));
	});

	test('a cancelled batch watches none and leaves nothing in flight', async () => {
		const { registry, batch, request, watch } = setup();
		batch.hold();
		const watching = watch(['ok:g1:x', 'ok:g2:y']);
		await settle();
		request.abort();
		batch.release();
		try {
			await watching;
			assert.fail('expected a refusal');
		} catch (error) {
			assert.instanceOf(error, ThrownJsonrpcError);
			assert.strictEqual(error.code, JSONRPC_ERROR_CODES.request_cancelled);
		}
		assert.isNull(registry.occupancy('ok:g2:y'));
		assert.strictEqual(registry.evict({ kind: 'scope', scope: 'g2' }, 'removed').pending, 0);
	});

	test('a verdict count other than the batch is an internal error', async () => {
		const connections = new ConnectionRegistry({ log: null });
		const registry = new RoomRegistry(connections);
		const controller = new AbortController();
		const id = connections.add_connection(
			create_fake_ws().ws,
			create_test_identity({ account_id: create_uuid() }),
			controller
		);
		const logged: Array<Array<unknown>> = [];
		const ctx = {
			auth: { account: { id: create_uuid() }, actor: { id: create_uuid() }, role_grants: [] },
			connection_id: id,
			db: {},
			signal: controller.signal,
			log: { error: (...args: Array<unknown>) => logged.push(args) }
		} as unknown as ActionActorContext;
		try {
			await watch_rooms(
				ctx,
				'test_watch_rooms',
				{ registry, authorize: { authorize_watches: () => [{ allow: true }] } },
				['a', 'b']
			);
			assert.fail('expected a refusal');
		} catch (error) {
			assert.instanceOf(error, ThrownJsonrpcError);
			assert.strictEqual(error.code, JSONRPC_ERROR_CODES.internal_error);
			assert.strictEqual(error.message, 'room watch authorization failed');
		}
		assert.strictEqual(logged.length, 1);
		assert.include(String(logged[0]![0]), '[test_watch_rooms]');
		assert.deepStrictEqual(logged[0]![1], { rooms: 2, verdicts: 1 });
		assert.strictEqual(registry.evict({ kind: 'room', room_id: 'a' }, 'removed').pending, 0);
	});

	test('off a socket it answers method_not_found', async () => {
		const { ctx, registry, batch } = setup();
		try {
			await watch_rooms(
				{ ...ctx, connection_id: undefined },
				'test_watch_rooms',
				{ registry, authorize: batch.authorize },
				['ok:g1:a']
			);
			assert.fail('expected a refusal');
		} catch (error) {
			assert.instanceOf(error, ThrownJsonrpcError);
			assert.strictEqual(error.code, JSONRPC_ERROR_CODES.method_not_found);
		}
	});
});

describe('admit_credential_types', () => {
	const build = (options: RoomActionsOptions) =>
		create_room_actions(
			{
				registry: new RoomRegistry(new ConnectionRegistry({ log: null })),
				authorize: { authorize: () => ({ allow: true }) },
				limiter: null
			},
			options
		);

	test('narrows join and watch alone, and the specs match the actions', () => {
		const options: RoomActionsOptions = { admit_credential_types: ['session'] };
		const actions = build(options);
		const specs = to_room_action_specs(options);
		assert.deepStrictEqual(
			actions.map((a) => a.spec),
			specs
		);
		for (const spec of specs) {
			const admits = spec.method === 'room_join' || spec.method === 'room_watch';
			assert.deepStrictEqual(
				spec.auth?.credential_types,
				admits ? ['session'] : undefined,
				spec.method
			);
		}
	});

	test('null or empty, every verb is the declared spec', () => {
		const each: Array<RoomActionsOptions> = [
			{ admit_credential_types: null },
			{ admit_credential_types: [] }
		];
		for (const options of each) {
			assert.deepStrictEqual(
				build(options).map((a) => a.spec),
				[...all_room_action_specs]
			);
			assert.deepStrictEqual(to_room_action_specs(options), [...all_room_action_specs]);
		}
		// the declared specs stay untouched
		assert.isUndefined(
			(all_room_action_specs[0].auth as { credential_types?: unknown }).credential_types
		);
	});
});

describe('queue_room_evict and queue_room_withdraw', () => {
	/** A registry with one actor seated in `line`, and a check that it still is. */
	const seated_registry = () => {
		const connections = new ConnectionRegistry({ log: null });
		const registry = new RoomRegistry(connections);
		const id = connections.add_connection(
			create_fake_ws().ws,
			create_test_identity({ account_id: create_uuid() }),
			new AbortController()
		);
		const actor_id = create_uuid();
		const seat = () => {
			const pending = registry.reserve_seat({ connection_id: id, actor_id, room_id: 'line' });
			assert.ok(pending.ok);
			assert.ok(registry.admit_seat(pending.value).ok);
		};
		seat();
		const seated = () => (registry.occupancy('line')?.members.length ?? 0) > 0;
		return { registry, actor_id, connection_id: id, seat, seated };
	};

	/** Dispatch a handler that runs `queue` then ends as `outcome`, and flush what stays queued. */
	const dispatch = async (
		queue: (ctx: { post_commit_effects: Array<() => void | Promise<void>> }) => void,
		outcome: 'commit' | 'commit_failed' | 'throw'
	): Promise<void> => {
		const post_commit_effects: Array<() => void | Promise<void>> = [];
		try {
			await dispatch_with_post_commit_rollback(post_commit_effects, () => {
				queue({ post_commit_effects });
				if (outcome === 'commit_failed') {
					throw new TransactionCommitError({ cause: new Error('connection lost') });
				}
				if (outcome === 'throw') throw new Error('handler boom');
			});
		} catch {
			// the dispatcher answers the error; the flush still runs
		}
		for (const fn of post_commit_effects) void fn();
	};

	test('a commit and a failed commit step evict; a handler throw does not', async () => {
		const { registry, seat, seated } = seated_registry();
		const queue = (ctx: { post_commit_effects: Array<() => void | Promise<void>> }) =>
			queue_room_evict(ctx, registry, { kind: 'room', room_id: 'line' }, 'room_closed');
		await dispatch(queue, 'throw');
		assert.isTrue(seated(), 'a rollback evicts no one');
		await dispatch(queue, 'commit_failed');
		assert.isFalse(seated(), 'a failed commit step evicts');
		seat();
		await dispatch(queue, 'commit');
		assert.isFalse(seated(), 'a commit evicts');
	});

	test('a commit and a failed commit step withdraw, keeping the watch; a handler throw does not', async () => {
		const { registry, actor_id, connection_id, seat, seated } = seated_registry();
		const watch = registry.reserve_watch(connection_id, actor_id, 'line');
		assert.ok(watch.ok);
		assert.ok(registry.admit_watch(watch.value).ok);
		const queue = (ctx: { post_commit_effects: Array<() => void | Promise<void>> }) =>
			queue_room_withdraw(ctx, registry, actor_id, 'line');
		await dispatch(queue, 'throw');
		assert.isTrue(seated(), 'a rollback withdraws nothing');
		await dispatch(queue, 'commit_failed');
		assert.isFalse(seated(), 'a failed commit step withdraws');
		seat();
		await dispatch(queue, 'commit');
		assert.isFalse(seated(), 'a commit withdraws');
		assert.isNotNull(registry.occupancy('line'), 'the watch stays, so the room does');
	});
});
