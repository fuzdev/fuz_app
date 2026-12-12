/**
 * Tests for `PresenceRegistry` — holds and watches, the batch's two phases,
 * the cap counting actors, departures and who hears why, publish, and
 * disconnect — over a real `ConnectionRegistry` with fake sockets. The twin of
 * the Rust `fuz_realtime` presence registry's unit tests.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { is } from '@fuzdev/fuz_schema/schema.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import { PresenceSetId, type PresenceSnapshot } from '#lib/actions/presence_action_specs.ts';
import {
	PresenceRegistry,
	type PendingPresenceHold,
	type PresenceHeld,
	type PresenceRegistryOptions,
	type PresenceResult
} from '#lib/actions/presence_registry.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';
import { create_fake_ws, type FakeWs } from '#lib/testing/ws_round_trip.ts';
import { create_test_identity } from './connection_identity_helpers.ts';

interface Client {
	readonly id: Uuid;
	readonly actor: Uuid;
	readonly fake: FakeWs;
	readonly controller: AbortController;
	/** How many of `fake.sends` the test has read. */
	read: number;
}

/** Let the write pumps and the disconnect listeners run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const unwrap = <T>(result: PresenceResult<T>): T => {
	if (!result.ok) assert.fail(`refused: ${result.error}`);
	return result.value;
};

const refusal = <T>(result: PresenceResult<T>): string => {
	if (result.ok) assert.fail('expected a refusal');
	return result.error;
};

type Heard = [string, unknown];

interface HoldVerdict {
	readonly scope?: string | null;
	readonly max_present?: number | null;
}

class Harness {
	readonly connections: ConnectionRegistry;
	readonly presence: PresenceRegistry;

	constructor(options: PresenceRegistryOptions = {}) {
		this.connections = new ConnectionRegistry({ log: null });
		this.presence = new PresenceRegistry(this.connections, options);
	}

	/** A connection (a tab) for `actor`, a new one by default. */
	connect(actor: Uuid = create_uuid()): Client {
		const fake = create_fake_ws();
		const controller = new AbortController();
		const id = this.connections.add_connection(
			fake.ws,
			create_test_identity({ account_id: create_uuid() }),
			controller
		);
		return { id, actor, fake, controller, read: 0 };
	}

	reserve(
		client: Client,
		set_ids: Array<string>,
		actor: Uuid = client.actor
	): Array<PendingPresenceHold> {
		return unwrap(this.presence.reserve_holds(client.id, actor, set_ids));
	}

	admit(
		pending: Array<PendingPresenceHold>,
		verdict: HoldVerdict = {}
	): Array<PresenceHeld | null> {
		return unwrap(this.presence.admit_holds(pending.map((p) => ({ pending: p, ...verdict }))));
	}

	hold(
		client: Client,
		set_id: string,
		verdict: HoldVerdict = {},
		actor: Uuid = client.actor
	): PresenceHeld | null {
		return this.admit(this.reserve(client, [set_id], actor), verdict)[0] ?? null;
	}

	watch(client: Client, set_id: string, scope: string | null = null): PresenceSnapshot {
		const [pending] = unwrap(this.presence.reserve_watches(client.id, client.actor, [set_id]));
		const [snapshot] = unwrap(this.presence.admit_watches([{ pending: pending!, scope }]));
		return snapshot!;
	}

	present(set_id: string): Array<Uuid> {
		return this.presence.snapshot(set_id)?.members.map((m) => m.actor_id) ?? [];
	}

	/** Close the client's socket as its session does, and let the release run. */
	async disconnect(client: Client): Promise<void> {
		client.controller.abort();
		this.connections.remove_connection(client.id);
		await settle();
	}
}

/** `[method, params]` of every frame `client` was sent since the last read. */
const heard = async (client: Client): Promise<Array<Heard>> => {
	await settle();
	const fresh = client.fake.sends
		.slice(client.read)
		.map((text) => JSON.parse(text) as { method: string; params: unknown });
	client.read = client.fake.sends.length;
	return fresh.map((f) => [f.method, f.params]);
};

const joined = (set_id: string, seq: number, actor_id: Uuid): Heard => [
	'presence_joined',
	{ set_id, seq, member: { actor_id } }
];
const left = (set_id: string, seq: number, actor_id: Uuid): Heard => [
	'presence_left',
	{ set_id, seq, actor_id }
];
const hold_lost = (set_id: string, actor_id: Uuid, reason: string): Heard => [
	'presence_hold_lost',
	{ set_id, actor_id, reason }
];
const watch_ended = (set_id: string, reason: string): Heard => [
	'presence_watch_ended',
	{ set_id, reason }
];

describe('PresenceSetId', () => {
	test('is bounded as a room id is', () => {
		const valid = (id: string): boolean => is(PresenceSetId, id);
		assert.ok(valid('cord:1'));
		assert.ok(valid('a'.repeat(128)));
		assert.ok(!valid(''));
		assert.ok(!valid('a'.repeat(129)));
		assert.ok(!valid('a b'));
	});
});

describe('PresenceRegistry holds', () => {
	test('the first hold joins, a later one is silent, and the last leaves', async () => {
		const h = new Harness();
		const watcher = h.connect();
		assert.deepStrictEqual(h.watch(watcher, 'open:a'), { set_id: 'open:a', seq: 0, members: [] });
		const actor = create_uuid();
		const [tab1, tab2] = [h.connect(actor), h.connect(actor)];
		assert.deepStrictEqual(h.hold(tab1, 'open:a'), { set_id: 'open:a', joined: true });
		assert.deepStrictEqual(h.hold(tab2, 'open:a'), { set_id: 'open:a', joined: false });
		// one member for two holds: the snapshot never counts tabs
		assert.deepStrictEqual(h.present('open:a'), [actor]);
		assert.deepStrictEqual(await heard(watcher), [joined('open:a', 1, actor)]);

		assert.ok(h.presence.release(tab1.id, actor, 'open:a'));
		assert.deepStrictEqual(await heard(watcher), [], "a hold that isn't the last is silent");
		assert.ok(h.presence.release(tab2.id, actor, 'open:a'));
		assert.deepStrictEqual(await heard(watcher), [left('open:a', 2, actor)]);
		assert.ok(!h.presence.release(tab2.id, actor, 'open:a'), 'idempotent');
		assert.deepStrictEqual(h.present('open:a'), []);
	});

	test('seq moves only on joined and left', async () => {
		const h = new Harness();
		const actor = create_uuid();
		const [tab1, tab2] = [h.connect(actor), h.connect(actor)];
		h.hold(tab1, 'open:a');
		// silent events: a further hold, a watch, a publish, a hold's end that
		// leaves its actor present, an unwatch
		h.hold(tab2, 'open:a');
		const watcher = h.connect();
		assert.strictEqual(h.watch(watcher, 'open:a').seq, 1);
		await h.presence.publish('open:a', 'app_event', {});
		assert.ok(h.presence.release(tab2.id, actor, 'open:a'));
		const other = h.connect();
		h.watch(other, 'open:a');
		assert.ok(h.presence.unwatch(other.id, 'open:a'));
		assert.strictEqual(h.presence.snapshot('open:a')!.seq, 1);
		h.hold(h.connect(), 'open:a');
		assert.strictEqual(h.presence.snapshot('open:a')!.seq, 2);
		assert.ok(h.presence.release(tab1.id, actor, 'open:a'));
		const snapshot = h.presence.snapshot('open:a')!;
		assert.strictEqual(snapshot.seq, 3);
		assert.deepStrictEqual(h.watch(watcher, 'open:a'), snapshot, 'a watch answers the current seq');
	});

	test('an empty set is deleted and starts its seq again', () => {
		const h = new Harness();
		const client = h.connect();
		h.hold(client, 'open:a');
		assert.ok(h.presence.release(client.id, client.actor, 'open:a'));
		assert.strictEqual(h.presence.snapshot('open:a'), null);
		assert.strictEqual(h.watch(h.connect(), 'open:a').seq, 0);
	});

	test('the cap counts actors, and a verdict lowers it for a new actor only', () => {
		const h = new Harness({ max_present_per_set: 2 });
		const [alice, bob] = [create_uuid(), create_uuid()];
		assert.ok(h.hold(h.connect(alice), 'open:a'));
		assert.ok(h.hold(h.connect(bob), 'open:a'));
		// full: a third actor is refused, answered absent
		assert.strictEqual(h.hold(h.connect(), 'open:a'), null);
		// a further tab of a present actor is never refused as full
		assert.ok(h.hold(h.connect(alice), 'open:a'));
		assert.deepStrictEqual(h.present('open:a'), [alice, bob]);

		// a verdict's cap of 0 admits no one new, and only a new actor
		assert.strictEqual(h.hold(h.connect(), 'open:t', { max_present: 0 }), null);
		assert.strictEqual(h.presence.snapshot('open:t'), null, 'a refused hold leaves no set');
		assert.ok(h.hold(h.connect(alice), 'open:a', { max_present: 0 }));
		assert.ok(h.hold(h.connect(alice), 'open:t', { max_present: 1 }));
		assert.strictEqual(h.hold(h.connect(bob), 'open:t', { max_present: 1 }), null);
		// a verdict never raises the registry's cap
		assert.strictEqual(h.hold(h.connect(), 'open:a', { max_present: 10 }), null);
		// a malformed cap is the authorizer's bug, thrown before anything admits
		const client = h.connect();
		const pending = h.reserve(client, ['open:b']);
		assert.throws(() => h.admit(pending, { max_present: -1 }), /max_present/);
		assert.strictEqual(h.presence.snapshot('open:b'), null);
		assert.strictEqual(h.presence.in_flight, 0);
	});

	test('a rehold on the same connection is answered held and changes nothing', async () => {
		const h = new Harness();
		const watcher = h.connect();
		h.watch(watcher, 'open:a');
		const client = h.connect();
		h.hold(client, 'open:a', { scope: 'g1' });
		await heard(watcher);
		assert.deepStrictEqual(h.hold(client, 'open:a', { scope: 'g2' }), {
			set_id: 'open:a',
			joined: false
		});
		assert.deepStrictEqual(await heard(watcher), []);
		assert.deepStrictEqual(await heard(client), []);
		assert.strictEqual(h.presence.snapshot('open:a')!.seq, 1);
		// the hold keeps its first scope
		assert.deepStrictEqual(h.presence.evict({ kind: 'scope', scope: 'g2' }, 'removed'), {
			holds: 0,
			watches: 0,
			pending: 0
		});
		assert.ok(h.presence.holds(client.id, client.actor, 'open:a'));
		assert.ok(h.presence.release(client.id, client.actor, 'open:a'));
		assert.ok(!h.presence.holds(client.id, client.actor, 'open:a'));
	});

	test('actors on one connection hold apart', async () => {
		const h = new Harness();
		const watcher = h.connect();
		h.watch(watcher, 'open:a');
		const client = h.connect();
		const other = create_uuid();
		h.hold(client, 'open:a');
		h.hold(client, 'open:a', {}, other);
		assert.deepStrictEqual(h.present('open:a'), [client.actor, other]);
		assert.ok(h.presence.holds(client.id, other, 'open:a'));
		assert.deepStrictEqual(await heard(watcher), [
			joined('open:a', 1, client.actor),
			joined('open:a', 2, other)
		]);
		// a leave touches the acting actor's own hold alone
		assert.ok(h.presence.release(client.id, other, 'open:a'));
		assert.deepStrictEqual(await heard(watcher), [left('open:a', 3, other)]);
		assert.deepStrictEqual(h.present('open:a'), [client.actor]);
		// a disconnect releases each actor's hold
		h.hold(client, 'open:a', {}, other);
		await heard(watcher);
		await h.disconnect(client);
		const events = await heard(watcher);
		assert.strictEqual(events.length, 2);
		assert.ok(events.every(([method]) => method === 'presence_left'));
		assert.deepStrictEqual(h.present('open:a'), []);
	});
});

describe('PresenceRegistry departures', () => {
	test('a connection holding as two actors hears which one lost its hold', async () => {
		const h = new Harness();
		const client = h.connect();
		const other = create_uuid();
		h.hold(client, 'open:a');
		h.hold(client, 'open:a', {}, other);
		await heard(client);

		// a withdrawal of one actor: one hold_lost, naming it
		assert.deepStrictEqual(h.presence.withdraw(other, 'open:a'), { holds: 1, pending: 0 });
		assert.deepStrictEqual(await heard(client), [hold_lost('open:a', other, 'withdrawn')]);
		assert.ok(h.presence.holds(client.id, client.actor, 'open:a'));

		// an eviction of the other: one hold_lost, naming it
		h.hold(client, 'open:a', {}, other);
		await heard(client);
		const target = { kind: 'actor_in_set', actor_id: client.actor, set_id: 'open:a' } as const;
		assert.strictEqual(h.presence.evict(target, 'removed').holds, 1);
		assert.deepStrictEqual(await heard(client), [hold_lost('open:a', client.actor, 'removed')]);
		assert.ok(h.presence.holds(client.id, other, 'open:a'));

		// a set eviction ending both: one hold_lost per actor
		h.hold(client, 'open:a');
		await heard(client);
		h.presence.evict({ kind: 'set', set_id: 'open:a' }, 'closed');
		const by_actor = (a: Heard, b: Heard): number =>
			JSON.stringify(a[1]).localeCompare(JSON.stringify(b[1]));
		assert.deepStrictEqual(
			(await heard(client)).sort(by_actor),
			[hold_lost('open:a', client.actor, 'closed'), hold_lost('open:a', other, 'closed')].sort(
				by_actor
			)
		);
	});

	test("a withdrawal ends the actor's holds once and keeps its watches", async () => {
		const h = new Harness();
		const actor = create_uuid();
		const [tab1, tab2] = [h.connect(actor), h.connect(actor)];
		const watcher = h.connect();
		h.watch(watcher, 'open:a');
		h.watch(tab1, 'open:a');
		h.hold(tab1, 'open:a');
		h.hold(tab2, 'open:a');
		const other = h.connect();
		h.hold(other, 'open:a');
		// a hold in flight is refused too
		const pending = h.reserve(h.connect(actor), ['open:a']);
		for (const c of [tab1, tab2, watcher, other]) await heard(c);

		assert.deepStrictEqual(h.presence.withdraw(actor, 'open:a'), { holds: 2, pending: 1 });
		// one left for two holds; the watcher learns no reason
		assert.deepStrictEqual(await heard(watcher), [left('open:a', 3, actor)]);
		// each tab that lost a hold hears why, once; tab1's watch stays and hears
		// its own actor leave
		assert.deepStrictEqual(await heard(tab1), [
			left('open:a', 3, actor),
			hold_lost('open:a', actor, 'withdrawn')
		]);
		assert.deepStrictEqual(await heard(tab2), [hold_lost('open:a', actor, 'withdrawn')]);
		assert.deepStrictEqual(await heard(other), []);
		assert.deepStrictEqual(h.admit(pending), [null]);
		assert.deepStrictEqual(h.present('open:a'), [other.actor]);
		assert.ok(h.presence.unwatch(tab1.id, 'open:a'), 'the watch stayed');
		// a withdrawal that finds nothing tells no one
		assert.deepStrictEqual(h.presence.withdraw(actor, 'open:a'), { holds: 0, pending: 0 });
		assert.deepStrictEqual(await heard(watcher), []);
	});

	test('hold_lost reaches only the connection that lost the hold', async () => {
		const h = new Harness();
		const actor = create_uuid();
		const [tab1, tab2] = [h.connect(actor), h.connect(actor)];
		const watcher = h.connect();
		h.watch(watcher, 'open:a');
		h.hold(tab1, 'open:a', { scope: 'g1' });
		h.hold(tab2, 'open:a', { scope: 'g2' });
		for (const c of [tab1, tab2, watcher]) await heard(c);
		// a scope eviction reaching one of the actor's holds: silent to the set,
		// told to that tab alone, though its person stays present
		assert.deepStrictEqual(
			h.presence.evict({ kind: 'actor_in_scope', actor_id: actor, scope: 'g1' }, 'access_ended'),
			{ holds: 1, watches: 0, pending: 0 }
		);
		assert.deepStrictEqual(await heard(tab1), [hold_lost('open:a', actor, 'access_ended')]);
		assert.deepStrictEqual(await heard(tab2), []);
		assert.deepStrictEqual(await heard(watcher), []);
		assert.deepStrictEqual(h.present('open:a'), [actor]);
		assert.ok(!h.presence.holds(tab1.id, actor, 'open:a'));
		assert.ok(h.presence.holds(tab2.id, actor, 'open:a'));
	});

	test('an eviction ends holds and watches and tells each why', async () => {
		const h = new Harness();
		const evictee = h.connect();
		const stayer = h.connect();
		for (const set_id of ['open:a', 'open:b']) {
			h.watch(evictee, set_id, 'g');
			h.hold(evictee, set_id, { scope: 'g' });
			h.watch(stayer, set_id);
		}
		await heard(evictee);
		await heard(stayer);

		// an actor-in-set target: that set alone
		assert.deepStrictEqual(
			h.presence.evict(
				{ kind: 'actor_in_set', actor_id: evictee.actor, set_id: 'open:a' },
				'access_ended'
			),
			{ holds: 1, watches: 1, pending: 0 }
		);
		assert.deepStrictEqual(await heard(evictee), [
			hold_lost('open:a', evictee.actor, 'access_ended'),
			watch_ended('open:a', 'access_ended')
		]);
		assert.deepStrictEqual(await heard(stayer), [left('open:a', 2, evictee.actor)]);
		assert.ok(h.presence.holds(evictee.id, evictee.actor, 'open:b'));

		// a set target closes it: every hold and watch, told `closed`
		h.hold(stayer, 'open:b');
		await heard(evictee);
		await heard(stayer);
		assert.deepStrictEqual(h.presence.evict({ kind: 'set', set_id: 'open:b' }, 'closed'), {
			holds: 2,
			watches: 2,
			pending: 0
		});
		for (const c of [evictee, stayer]) {
			assert.deepStrictEqual(await heard(c), [
				hold_lost('open:b', c.actor, 'closed'),
				watch_ended('open:b', 'closed')
			]);
		}
		assert.strictEqual(h.presence.snapshot('open:b'), null);

		// an actor target, by now naming nothing, removes nothing
		assert.deepStrictEqual(
			h.presence.evict({ kind: 'actor', actor_id: evictee.actor }, 'removed'),
			{
				holds: 0,
				watches: 0,
				pending: 0
			}
		);
	});

	test('a scope eviction reaches holds and watches in flight', () => {
		const h = new Harness();
		const client = h.connect();
		const pending = h.reserve(client, ['open:a']);
		const [watch] = unwrap(h.presence.reserve_watches(client.id, client.actor, ['open:a']));
		assert.strictEqual(h.presence.evict({ kind: 'scope', scope: 'g1' }, 'removed').pending, 2);
		// a verdict under the evicted scope is left out; another scope's admits
		assert.deepStrictEqual(h.admit(pending, { scope: 'g1' }), [null]);
		assert.deepStrictEqual(unwrap(h.presence.admit_watches([{ pending: watch!, scope: 'g1' }])), [
			null
		]);
		const again = h.reserve(client, ['open:a']);
		h.presence.evict({ kind: 'scope', scope: 'g1' }, 'removed');
		assert.ok(h.admit(again, { scope: 'g2' })[0]);
		assert.strictEqual(h.presence.in_flight, 0);
	});

	test('a set eviction refuses work in flight', () => {
		const h = new Harness();
		const client = h.connect();
		const pending = h.reserve(client, ['open:a']);
		assert.strictEqual(h.presence.evict({ kind: 'set', set_id: 'open:a' }, 'closed').pending, 1);
		assert.deepStrictEqual(h.admit(pending), [null]);
		assert.strictEqual(h.presence.snapshot('open:a'), null);
	});
});

describe('PresenceRegistry batches', () => {
	test('a batch admits in order, leaving out what flight refused', () => {
		const h = new Harness();
		const client = h.connect();
		const pending = h.reserve(client, ['open:a', 'open:b', 'open:c']);
		h.presence.evict({ kind: 'actor_in_set', actor_id: client.actor, set_id: 'open:b' }, 'removed');
		assert.deepStrictEqual(
			h.admit(pending).map((held) => held?.set_id ?? null),
			['open:a', null, 'open:c']
		);
	});

	test('a batch past a bound admits none', () => {
		const h = new Harness({ max_holds_per_connection: 2, max_watches_per_connection: 2 });
		const client = h.connect();
		h.hold(client, 'open:a');
		// a set already held counts nothing; a new one counts once
		const fits = h.reserve(client, ['open:a', 'open:b']);
		assert.strictEqual(fits.length, 2);
		for (const p of fits) p.cancel();
		assert.strictEqual(
			refusal(h.presence.reserve_holds(client.id, client.actor, ['open:b', 'open:c'])),
			'hold_limit'
		);
		// a hold as another actor counts on the connection too
		assert.strictEqual(
			refusal(h.presence.reserve_holds(client.id, create_uuid(), ['open:a', 'open:b'])),
			'hold_limit'
		);
		// two batches each fitting alone: the second admit refuses whole
		const first = h.reserve(client, ['open:b']);
		const second = h.reserve(client, ['open:c']);
		assert.ok(h.presence.admit_holds(first.map((pending) => ({ pending }))).ok);
		assert.strictEqual(
			refusal(h.presence.admit_holds(second.map((pending) => ({ pending })))),
			'hold_limit'
		);
		assert.ok(!h.presence.holds(client.id, client.actor, 'open:c'));

		h.watch(client, 'open:a');
		assert.strictEqual(
			refusal(h.presence.reserve_watches(client.id, client.actor, ['open:b', 'open:c'])),
			'watch_limit'
		);
		assert.strictEqual(h.presence.in_flight, 0);
	});

	test("a release supersedes the connection's hold in flight", () => {
		const h = new Harness();
		const client = h.connect();
		const pending = h.reserve(client, ['open:a']);
		assert.ok(h.presence.release(client.id, client.actor, 'open:a'));
		assert.deepStrictEqual(h.admit(pending), [null]);
		assert.strictEqual(h.presence.snapshot('open:a'), null);
	});

	test('a closed socket refuses a batch at either phase', () => {
		const h = new Harness();
		const client = h.connect();
		const pending = h.reserve(client, ['open:a']);
		client.controller.abort();
		assert.strictEqual(
			refusal(h.presence.admit_holds(pending.map((p) => ({ pending: p })))),
			'connection_closed'
		);
		assert.strictEqual(
			refusal(h.presence.reserve_holds(client.id, client.actor, ['open:a'])),
			'connection_closed'
		);
		assert.strictEqual(h.presence.snapshot('open:a'), null);
	});

	test('an admit on another registry admits nothing', () => {
		const h = new Harness();
		const other = new PresenceRegistry(h.connections);
		const client = h.connect();
		const pending = h.reserve(client, ['open:a']);
		assert.deepStrictEqual(unwrap(other.admit_holds(pending.map((p) => ({ pending: p })))), [null]);
		// the handle released itself at the registry that issued it
		assert.strictEqual(h.presence.in_flight, 0);
	});
});

describe('PresenceRegistry disconnect, publish, and clear', () => {
	test('a disconnect releases holds, watches, and work in flight', async () => {
		const h = new Harness();
		const actor = create_uuid();
		const [tab1, tab2] = [h.connect(actor), h.connect(actor)];
		const watcher = h.connect();
		h.watch(watcher, 'open:a');
		h.hold(tab1, 'open:a');
		h.watch(tab1, 'open:a');
		h.hold(tab2, 'open:a');
		const pending = h.reserve(tab1, ['open:b']);
		await heard(watcher);
		await heard(tab2);

		await h.disconnect(tab1);
		// its actor stays present through the other tab: nobody hears a thing
		assert.deepStrictEqual(await heard(watcher), []);
		assert.deepStrictEqual(await heard(tab2), []);
		assert.deepStrictEqual(h.present('open:a'), [actor]);
		assert.ok(!h.presence.admit_holds(pending.map((p) => ({ pending: p }))).ok);
		assert.strictEqual(h.presence.in_flight, 0);
		await h.disconnect(tab2);
		assert.deepStrictEqual(await heard(watcher), [left('open:a', 2, actor)]);
		await h.disconnect(watcher);
		assert.strictEqual(h.presence.snapshot('open:a'), null);
		assert.strictEqual(h.presence.connection_count(), 0);
	});

	test('a publish reaches each watcher once and no hold', async () => {
		const h = new Harness();
		const [watcher, holder, both] = [h.connect(), h.connect(), h.connect()];
		h.watch(watcher, 'open:a');
		h.hold(holder, 'open:a');
		h.watch(both, 'open:a');
		h.hold(both, 'open:a');
		// watching again is the same watch: one per connection
		h.watch(both, 'open:a');
		for (const c of [watcher, holder, both]) await heard(c);
		assert.strictEqual(await h.presence.publish('open:a', 'app_event', { n: 1 }), 2);
		const event: Heard = ['app_event', { n: 1 }];
		assert.deepStrictEqual(await heard(watcher), [event]);
		assert.deepStrictEqual(await heard(both), [event]);
		assert.deepStrictEqual(await heard(holder), [], 'a hold alone hears no publish');
		assert.strictEqual(await h.presence.publish('open:none', 'app_event', {}), 0);
		await assert_rejects(
			() => h.presence.publish('open:a', 'presence_joined', {}),
			/reserved prefix/
		);
	});

	test("a publish refuses a room method: nothing published passes for a room's event", async () => {
		const h = new Harness();
		const a = h.connect();
		h.watch(a, 'open:a');
		await heard(a);
		await assert_rejects(() => h.presence.publish('open:a', 'room_x', {}), /reserved prefix/);
		await assert_rejects(
			() => h.presence.publish_to_actors('open:a', new Set([a.actor]), 'room_x', {}),
			/reserved prefix/
		);
		assert.deepStrictEqual(await heard(a), [], 'nothing was sent');
	});

	test('a publish to actors reaches only their watches, and none evicted', async () => {
		const h = new Harness();
		const [a, b] = [h.connect(), h.connect()];
		h.watch(a, 'open:a');
		h.watch(b, 'open:a');
		const named = new Set([a.actor]);
		assert.strictEqual(await h.presence.publish_to_actors('open:a', named, 'app_event', {}), 1);
		assert.strictEqual((await heard(a)).length, 1);
		assert.deepStrictEqual(await heard(b), []);
		assert.strictEqual(await h.presence.publish_to_actors('open:a', new Set(), 'app_event', {}), 0);
		await assert_rejects(
			() => h.presence.publish_to_actors('open:a', new Set(), 'presence_left', {}),
			/reserved prefix/
		);
		h.presence.evict({ kind: 'actor', actor_id: a.actor }, 'removed');
		assert.deepStrictEqual(await heard(a), [watch_ended('open:a', 'removed')]);
		assert.strictEqual(await h.presence.publish_to_actors('open:a', named, 'app_event', {}), 0);
		assert.strictEqual(await h.presence.publish('open:a', 'app_event', {}), 1);
		assert.deepStrictEqual(await heard(a), []);
		assert.strictEqual((await heard(b)).length, 1);
	});

	test("no event or answer counts an actor's holds", async () => {
		const h = new Harness();
		const watcher = h.connect();
		h.watch(watcher, 'open:a');
		const actor = create_uuid();
		const tabs = [h.connect(actor), h.connect(actor), h.connect(actor)];
		// only the holder's own answers say which hold made it present
		assert.deepStrictEqual(
			tabs.map((tab) => h.hold(tab, 'open:a')!.joined),
			[true, false, false]
		);
		assert.deepStrictEqual(h.watch(h.connect(), 'open:a').members, [{ actor_id: actor }]);
		for (const tab of tabs) h.presence.release(tab.id, actor, 'open:a');
		assert.deepStrictEqual(await heard(watcher), [
			joined('open:a', 1, actor),
			left('open:a', 2, actor)
		]);
	});

	test('clear drops everything and refuses what is in flight', async () => {
		const h = new Harness();
		const client = h.connect();
		h.hold(client, 'open:a');
		h.watch(client, 'open:a');
		const pending = h.reserve(client, ['open:b']);
		await heard(client);
		h.presence.clear();
		assert.deepStrictEqual(await heard(client), [], 'a clear tells no one');
		assert.strictEqual(h.presence.snapshot('open:a'), null);
		assert.ok(!h.presence.holds(client.id, client.actor, 'open:a'));
		assert.deepStrictEqual(h.admit(pending), [null]);
		// the connection holds again from nothing
		assert.ok(h.hold(client, 'open:a')!.joined);
	});

	test('the options are checked', () => {
		const connections = new ConnectionRegistry({ log: null });
		assert.throws(() => new PresenceRegistry(connections, { max_present_per_set: 0 }));
		assert.throws(() => new PresenceRegistry(connections, { max_holds_per_connection: -1 }));
		assert.throws(() => new PresenceRegistry(connections, { max_watches_per_connection: 1.5 }));
	});
});

describe('the publish fence', () => {
	/** Whether `promise` has settled once the pending turns have run. */
	const is_settled = async (promise: Promise<unknown>): Promise<boolean> => {
		let settled = false;
		void promise.then(
			() => (settled = true),
			() => (settled = true)
		);
		await settle();
		return settled;
	};

	test('a publish waits out a held fence and misses the evicted', async () => {
		const h = new Harness();
		const [gone, stays] = [h.connect(), h.connect()];
		h.watch(gone, 'open:a');
		h.watch(stays, 'open:a');
		await heard(gone);
		await heard(stays);

		const fence = await h.presence.fence('open:a');
		assert.strictEqual(fence.set_id, 'open:a');
		const publishing = h.presence.publish('open:a', 'app_event', {});
		const narrowed = h.presence.publish_to_actors(
			'open:a',
			new Set([gone.actor, stays.actor]),
			'app_narrow',
			{}
		);
		assert.isFalse(await is_settled(publishing), 'the fence holds the publish');
		assert.isFalse(await is_settled(narrowed), 'and the narrowed one');
		assert.deepStrictEqual(await heard(gone), []);

		h.presence.evict({ kind: 'actor_in_set', actor_id: gone.actor, set_id: 'open:a' }, 'removed');
		fence.release();
		assert.strictEqual(await publishing, 1);
		assert.strictEqual(await narrowed, 1);
		assert.deepStrictEqual(await heard(gone), [watch_ended('open:a', 'removed')]);
		assert.deepStrictEqual(await heard(stays), [
			['app_event', {}],
			['app_narrow', {}]
		]);
		assert.strictEqual(h.presence.fenced_sets, 0);
	});

	test('a fence holds its own set alone, and a release is idempotent', async () => {
		const h = new Harness();
		const watcher = h.connect();
		h.watch(watcher, 'open:b');
		await heard(watcher);
		const fence = await h.presence.fence('open:a');
		assert.strictEqual(await h.presence.publish('open:b', 'app_event', {}), 1);
		assert.strictEqual((await heard(watcher)).length, 1);
		// a refused method rejects at once, even on the fenced set
		await assert_rejects(() => h.presence.publish('open:a', 'presence_x', {}), /reserved prefix/);
		assert.strictEqual(h.presence.fenced_sets, 1);
		fence.release();
		fence.release();
		assert.strictEqual(h.presence.fenced_sets, 0);
	});

	test('fences of one set queue in order, and a publish waits for those ahead of it', async () => {
		const h = new Harness();
		const watcher = h.connect();
		h.watch(watcher, 'open:a');
		await heard(watcher);
		const first = await h.presence.fence('open:a');
		const second = h.presence.fence('open:a');
		const publishing = h.presence.publish('open:a', 'app_event', {});
		assert.isFalse(await is_settled(second), 'the first fence holds the second');
		// a second release of the first changes nothing for the second
		first.release();
		first.release();
		const held = await second;
		assert.isFalse(await is_settled(publishing), 'queued behind the second too');
		assert.deepStrictEqual(await heard(watcher), []);
		assert.strictEqual(h.presence.fenced_sets, 1);
		held.release();
		assert.strictEqual(await publishing, 1);
		assert.strictEqual(h.presence.fenced_sets, 0);
	});

	test('the fence map holds only sets in use', async () => {
		const h = new Harness();
		for (let i = 0; i < 100; i++) {
			const set_id = `open:${i}`;
			const fence = await h.presence.fence(set_id);
			const waiting = h.presence.publish(set_id, 'app_event', {});
			assert.strictEqual(h.presence.fenced_sets, 1);
			fence.release();
			assert.strictEqual(await waiting, 0);
			assert.strictEqual(h.presence.fenced_sets, 0, `set ${i}`);
		}
	});
});
