/**
 * Presence sets over the WebSocket registry: a set's watchers hear the set's
 * publishes and who is present. The TS twin of the Rust spine's
 * `fuz_realtime::presence_registry`.
 *
 * A set is a key (`PresenceSetId`) the consumer chooses — a group keyed by its
 * id, say — holding **holds** and **watches**. A hold is one actor's place in
 * the set on one connection, keyed by connection and actor (a connection whose
 * requests act as different actors of one account, the dispatcher's `acting`
 * selector, holds once per actor). An actor is **present** while it has any
 * hold, so a person with three tabs open is present once: a second connection
 * of the same actor adds a hold, and the actor stays present until its last
 * hold ends. That is where presence differs from a room, whose newer join
 * takes over the seat, since a seat is one addressable endpoint in a call; a
 * presence set has no endpoints, only who is there. A watch is one per
 * connection and set, whichever actor last asked for it, and it is the set's
 * audience: watchers hear who becomes present and who stops being present,
 * and what the consumer publishes to the set. A hold alone hears nothing of
 * the set.
 *
 * The verbs over it are `actions/presence_actions.ts`; this module holds the
 * state and the fan-out, composed of the building blocks a registry over the
 * connection registry shares with the room registry (`actions/hub_*.ts`).
 * Sets live in memory and die with the process.
 *
 * ## One step, one order
 *
 * Every method runs without an `await`, so no check is separated from its
 * mutation (the Rust registry's one lock), and every notification is queued
 * in that step, so each set's events carry a `seq` that orders them: one
 * counter per set, bumped by `presence_joined` and `presence_left` alone — a
 * further hold, a hold's end that leaves its actor present, a watch, and a
 * publish move nothing. A watch answers the set's current `seq`, and a client
 * drops the events at or below it. A set with no one present and no watches
 * is deleted; a new one starts its `seq` again at zero. Order across sets is
 * unspecified.
 *
 * ## Two phases
 *
 * Holds and watches run in batches, each as a reserve (`reserve_holds`,
 * `reserve_watches`), the consumer's authorizer reading once for the batch,
 * then an admit (`admit_holds`, `admit_watches`), as a room's watches run
 * (`actions/room_registry.ts`, "Two-phase join", holds the argument): an
 * eviction committing while the authorizer reads still reaches the batch's
 * entries in flight. Each bound — `max_watches_per_connection` and
 * `max_holds_per_connection` — holds for a batch as a whole, refusing it whole
 * (`watch_limit`, `hold_limit`); an entry an eviction or the connection's own
 * release reached in flight is answered `null` and the rest admitted. A closed
 * socket refuses the batch.
 *
 * A hold of a set the connection already holds as that actor answers held and
 * changes nothing, its scope kept. The cap, `max_present_per_set`, counts
 * actors present: a further hold of an actor already present is never refused
 * as full, and a verdict's `max_present` lowers the cap only for a new actor
 * (a `0` admits no one new). A hold refused as full is answered `null`.
 *
 * ## Departures
 *
 * An actor's first hold in a set tells the watchers `presence_joined`; later
 * holds are silent. A hold ending tells them `presence_left` only when it was
 * the actor's last, and a call ending several of an actor's holds in a set (a
 * withdrawal, an eviction) tells them once. So the set learns who is present
 * and never how many holds anyone has.
 *
 * - `release` ends the connection's own hold as an actor, and refuses that hold
 *   in flight.
 * - `withdraw` ends an actor's holds in a set on every connection and its holds
 *   in flight there, keeping its watches: for a hold the actor chose
 *   (appearing online), taken back when it does.
 * - `evict` is the consumer's call when its own authority changes, made after
 *   the change commits: by actor, actor within a scope, actor within a set,
 *   set, or scope (`PresenceEvictTarget`), over holds, watches, and work in
 *   flight alike. A scope matches each hold by the scope it was admitted under,
 *   so an eviction reaching only some of an actor's holds is silent to the set
 *   while the actor stays present.
 * - A disconnect releases the connection's holds, watches, and work in flight:
 *   the first thing a connection reserves adds one listener on its socket
 *   signal for the connection's life.
 *
 * ## Who hears why
 *
 * The set hears only `presence_joined` and `presence_left`, never a reason.
 * Why goes only to the connection that lost something: `presence_hold_lost`
 * (`{set_id, actor_id, reason}`, `PresenceHoldLostReason`) once per connection
 * and actor whose hold the server ended, by an eviction or a withdrawal,
 * whether or not the actor stays present through another hold — otherwise a
 * tab whose hold ended while another tab keeps its person present would never
 * learn it; the `actor_id` says which of a connection's actors lost it, since a
 * connection holds a set once per actor — and
 * `presence_watch_ended` (`PresenceWatchEndedReason`) to each watch an
 * eviction ended. A connection's own release, unwatch, and disconnect tell it
 * nothing. In each set a step reaches, every hold and watch it ends there is
 * removed before anyone is told; then the set hears each departure, then each
 * connection that lost a hold hears why, then each removed watch its end.
 *
 * ## Publish
 *
 * `publish` is the consumer's own notification to a set's watchers, once per
 * connection, with no `seq`; `publish_to_actors` narrows it to the watches
 * admitted as one of the named actors. Both fan out in one step with `evict`,
 * so a publish made after the evict call never reaches the evicted watch; one
 * made before it may. Both wait out the set's publish fence first (below), so
 * a write that commits after a removal never reaches the removed, however the
 * two requests' effects interleave.
 *
 * A connection may also hear a publish before its own watch's answer arrives;
 * a published notification that needs ordering carries its own. Likewise a
 * `presence_hold_lost` or `presence_watch_ended` may arrive before the answer
 * that admitted the hold or watch it ends: a client applies each when it
 * arrives and never takes a set back from a later answer.
 *
 * A consumer's method must not start with any of
 * `PRESENCE_RESERVED_METHOD_PREFIXES` — the presence registry's own
 * notifications' and the room registry's — so nothing published on a socket
 * passes for a presence or room event.
 *
 * ## The publish fence
 *
 * The step orders a publish against an evict *call*, not against the database
 * commits behind them: a write that commits after a removal, but publishes
 * before the removal's post-commit eviction has run, would still reach the
 * removed member. Single-threaded as the process is, that interleaving is
 * real: two requests' commits answer on two database connections in either
 * order, and each request flushes its effects when its own answer arrives. So
 * each set has a **fence** (`fence`, `PresenceFence`):
 *
 * - A verb that takes someone out of a set (a member removed, a group
 *   deleted) acquires the set's fence inside its transaction, last, after
 *   every database lock it takes, and hands it to the post-commit revocation
 *   that evicts and only then releases it, both in one call:
 *   `queue_presence_evict` (`actions/presence_actions.ts`) with the sets to
 *   fence. `fence` hands out a bare fence for test seams; a consumer holding
 *   one could strand it.
 * - Every publish waits, after its own commit, until no fence held or awaited
 *   when it was called is held, then fans out in one step. A write whose
 *   commit follows the removal's therefore publishes after the eviction: the
 *   removal held the fence before it committed. A write that committed before
 *   the removal and publishes after the eviction reaches everyone still in the
 *   set.
 * - A handler throw discards the revocation and releases the fence with it,
 *   evicting nothing, and the publishes waiting on it go out as they would
 *   have; a failed commit step runs the revocation, since that commit may have
 *   landed the removal, so the eviction runs and the fence is released either
 *   way. A publish is delayed behind a removal in flight, never dropped.
 *
 * A set with no fence held or awaited has no entry, so a publish to it fans
 * out in the call's own step, waiting on nothing; an entry lives while anyone
 * holds or awaits its fence.
 *
 * A fence has no destructor: it is released by the revocation it was handed
 * to, by that revocation's discard, or by its own `release()`, and by nothing
 * else. `queue_presence_evict` acquires its fences and queues the revocation
 * in one step, so no handler holds a bare fence it could strand; the
 * revocation releases them in a `finally`, so a throwing evict can't skip it.
 *
 * **Lock order.** No holder waits on anyone waiting for the same fence, so the
 * fence adds no deadlock, given the consumer's rule: **acquire the fence last**
 * in the transaction, after every database lock the verb takes, and **release
 * it only in the revocation**. Then the only database work left to the holder
 * is the dispatcher's (its role reconfirm, a share lock on the caller's own
 * grants, and the commit), and none of it can wait on another fence's waiter:
 *
 * - another removal fencing any of the same sets waits for a fence only once
 *   it holds every database lock its own work takes, so it can hold nothing
 *   the holder's remaining work needs, provided **two removals whose fence
 *   lists overlap share a database lock taken before fencing** (a row of the
 *   group both remove from, say) and so queue on it, not on a fence. Two such
 *   removals sharing no lock would hold their own locks while one waits on the
 *   other's fence; the consumer orders them by a lock first.
 * - a publish waits for the fence only after its own commit, in a post-commit
 *   effect, whose request has already released its transaction, and it waits
 *   holding no database client.
 *
 * A verb fencing several sets acquires them in one order every verb shares, as
 * it would any two locks: `queue_presence_evict` sorts and dedupes the sets it
 * fences, so its callers share set-id order. **One fence per set per
 * request**: neither the fence nor a publish's wait on it is reentrant, so a
 * second fence of a set the request holds would wait on itself;
 * `queue_presence_evict` throws on one, before acquiring anything (the Rust
 * twin refuses it as an internal error), and `fence` used bare would hang. **Never publish inside a
 * transaction**: a publish waiting on a fence while its transaction holds
 * locks can wait on a removal that waits on those locks.
 *
 * **What it covers.** The fence orders the consumer's own removals against its
 * own publishes, and nothing else. An eviction no fence guards (a socket
 * closed by a credential revocation, after its own commit) leaves the window
 * above open for it. The registry's own events, `presence_joined` and
 * `presence_left`, take no fence: they announce the set's state as the
 * registry holds it, which a watch sees until the evict call ends it, not a
 * committed write; fencing them would make every hold, release, and
 * disconnect wait.
 *
 * ## Bounds
 *
 * Actors present per set, watches and holds per connection, work in flight by
 * the connection's in-flight request cap, listeners at one per connection,
 * and fences at one per set a fence is held or awaited on.
 *
 * @module
 */

import type { Result } from '@fuzdev/fuz_util/result.ts';

import type { Uuid } from '../primitive_schemas.ts';
import type { ConnectionRegistry } from './connection_registry.ts';
import {
	DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION,
	DEFAULT_PRESENCE_MAX_PRESENT_PER_SET,
	DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION,
	presence_hold_lost_action_spec,
	presence_joined_action_spec,
	presence_left_action_spec,
	presence_watch_ended_action_spec,
	type PresenceHoldLostParams,
	type PresenceHoldLostReason,
	type PresenceJoinedParams,
	type PresenceLeftParams,
	type PresenceSetId,
	type PresenceSnapshot,
	type PresenceWatchEndedParams,
	type PresenceWatchEndedReason
} from './presence_action_specs.ts';
import { MAX_POISONED_SCOPES, type EvictReason, type RealtimeScope } from './realtime_scope.ts';
import { admissible, admissible_watches, batch_fits, BatchBudget } from './hub_batch.ts';
import { Fanout, publish_frame } from './hub_fanout.ts';
import {
	Flight,
	flight_handle_set,
	flight_handle_take,
	flight_handle_cancel,
	type FlightEntry
} from './hub_flight.ts';
import { evict_target_key, evict_target_matches, type EvictTarget } from './hub_target.ts';
import { arm_waiter } from './hub_waiter.ts';
import { tell_watches_ended, Watchers } from './hub_watchers.ts';

/**
 * The prefixes of the presence and room registries' notifications: the
 * presence registry's (`presence_joined` and the rest) and the room registry's
 * (`room_member_joined` and the rest). The spine's other notifications on a
 * socket (`role_grant_offer_*`, say) aren't reserved. `publish` refuses each in a consumer's
 * method, so a published notification is never read as a presence or room
 * event. Twin of the Rust `PRESENCE_RESERVED_METHOD_PREFIXES`.
 */
export const PRESENCE_RESERVED_METHOD_PREFIXES: ReadonlyArray<string> = Object.freeze([
	'presence_',
	'room_'
]);

/**
 * A set's publish fence, held: every publish to the set waits until it is
 * released (module doc, "The publish fence"). The twin of the Rust
 * `PresenceFence`, which releases on drop; here `release` does, once, and
 * further calls do nothing.
 *
 * `queue_presence_evict` acquires it, last in a removal's transaction, and
 * hands it in the same step to the revocation that evicts and only then
 * releases it, and whose discard on a handler throw releases it unevicted;
 * `PresenceRegistry.fence` hands one out bare, for test seams.
 */
export interface PresenceFence {
	/** The set this fence holds. */
	readonly set_id: PresenceSetId;
	/** Release the fence; idempotent. */
	readonly release: () => void;
}

/**
 * One set's fences held or awaited: `tail` settles once the last of them is
 * released, each acquiring only once the one before it is, so it settles
 * after every one of them.
 */
interface FenceQueue {
	tail: Promise<void>;
	/** Fences held or awaited. */
	count: number;
}

/**
 * A presence batch's refusal, the whole batch's — the twin of the Rust
 * `PresenceError`: `connection_closed` (the connection is gone or closing),
 * `watch_limit` and `hold_limit` (the batch would pass the connection's bound).
 */
export type PresenceError = 'connection_closed' | 'watch_limit' | 'hold_limit';

/** A presence operation's outcome: its value, or its refusal. */
export type PresenceResult<T> = Result<{ value: T }, { error: PresenceError }>;

/** A `PresenceRegistry`'s bounds; each omitted field takes its default. */
export interface PresenceRegistryOptions {
	/**
	 * The most actors present in a set at once, a positive integer; a verdict
	 * may lower it for a new actor's hold, never raise it. Default
	 * `DEFAULT_PRESENCE_MAX_PRESENT_PER_SET`.
	 */
	readonly max_present_per_set?: number;
	/**
	 * The most sets one connection watches at once. Default
	 * `DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION`.
	 */
	readonly max_watches_per_connection?: number;
	/**
	 * The most holds one connection has at once, each set and actor one.
	 * Default `DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION`.
	 */
	readonly max_holds_per_connection?: number;
}

/** A registry's resolved options — every bound set. */
export interface PresenceRegistryLimits {
	readonly max_present_per_set: number;
	readonly max_watches_per_connection: number;
	readonly max_holds_per_connection: number;
}

/** A hold in flight to admit, with its verdict — one entry of `PresenceRegistry.admit_holds`. */
export interface PresenceHoldAdmit {
	readonly pending: PendingPresenceHold;
	/** The authority the hold is admitted under, for eviction. */
	readonly scope?: RealtimeScope | null;
	/**
	 * The cap on actors present for this hold, a non-negative integer below the
	 * registry's, applied only when the hold would make its actor present;
	 * omitted keeps the registry's.
	 */
	readonly max_present?: number | null;
}

/** A watch in flight to admit, with its verdict's scope — one entry of `PresenceRegistry.admit_watches`. */
export interface PresenceWatchAdmit {
	readonly pending: PendingPresenceWatch;
	/** The authority the watch is admitted under, for eviction. */
	readonly scope?: RealtimeScope | null;
}

/**
 * What an admitted hold answers: the set, and whether this hold made its actor
 * present (`false` when another hold already did). The answer goes only to
 * the holder's own connection.
 */
export interface PresenceHeld {
	readonly set_id: PresenceSetId;
	readonly joined: boolean;
}

/** What `PresenceRegistry.evict` removes. */
export type PresenceEvictTarget =
	/** Every hold and watch of an actor. */
	| { readonly kind: 'actor'; readonly actor_id: Uuid }
	/** An actor's holds and watches admitted under one scope. */
	| { readonly kind: 'actor_in_scope'; readonly actor_id: Uuid; readonly scope: RealtimeScope }
	/** An actor's holds and watches in one set, whatever their scope. */
	| { readonly kind: 'actor_in_set'; readonly actor_id: Uuid; readonly set_id: PresenceSetId }
	/** Every hold and watch of a set. */
	| { readonly kind: 'set'; readonly set_id: PresenceSetId }
	/** Every hold and watch admitted under a scope. */
	| { readonly kind: 'scope'; readonly scope: RealtimeScope };

/** What one `PresenceRegistry.evict` removed. */
export interface PresenceEvicted {
	/** Holds removed. */
	holds: number;
	/** Watches removed. */
	watches: number;
	/**
	 * Holds and watches in flight it reached: refused outright by an actor,
	 * actor-in-set, or set target; marked by a scope or actor-in-scope target
	 * (refused at admission only if their verdict names the scope).
	 */
	pending: number;
}

/** What one `PresenceRegistry.withdraw` removed. */
export interface PresenceWithdrawn {
	/** Holds removed. */
	holds: number;
	/** Holds in flight it refused. */
	pending: number;
}

/**
 * A hold in flight, between `PresenceRegistry.reserve_holds` and
 * `PresenceRegistry.admit_holds`. The admit consumes it; a caller that never
 * reaches the admit calls `cancel`, which removes it (in a `finally`, as the
 * Rust ticket's drop does).
 */
export class PendingPresenceHold {
	/** The set the hold is for. */
	readonly set_id: PresenceSetId;

	constructor(set_id: PresenceSetId) {
		this.set_id = set_id;
	}

	/** Cancel the hold, dropping its reservation, if it is still in flight. */
	cancel(): void {
		flight_handle_cancel(this);
	}
}

/**
 * A watch in flight, between `PresenceRegistry.reserve_watches` and
 * `PresenceRegistry.admit_watches` — the watch half of `PendingPresenceHold`.
 */
export class PendingPresenceWatch {
	/** The set the watch is for. */
	readonly set_id: PresenceSetId;

	constructor(set_id: PresenceSetId) {
		this.set_id = set_id;
	}

	/** Cancel the watch, dropping its reservation, if it is still in flight. */
	cancel(): void {
		flight_handle_cancel(this);
	}
}

/** One connection's hold of a set as an actor. */
interface Hold {
	readonly connection_id: Uuid;
	/** The authority it was admitted under, for eviction. */
	readonly scope: RealtimeScope | null;
}

/** An actor present in a set, and the holds that keep it there. */
interface Present {
	readonly actor_id: Uuid;
	/** Never empty while the actor is present. */
	holds: Array<Hold>;
}

interface PresenceSet {
	seq: number;
	/** Each actor present, in the order it became present. */
	present: Array<Present>;
	watchers: Watchers;
}

/** What one connection holds. */
interface ConnectionPresence {
	/** The socket signal its listener waits on. */
	signal: AbortSignal;
	/** Each set it holds with the actor it holds it as (`hold_key`). */
	holds: Set<string>;
	watches: Set<PresenceSetId>;
}

/** What a set's entry in flight is. */
type PendingKind = 'hold' | 'watch';

/** A hold or watch in flight. */
type Pending = FlightEntry<PresenceSetId, PendingKind>;

/**
 * A connection's hold of `set_id` as `actor_id`, as one string: a set id holds
 * no space, so the pair reads back unambiguously.
 */
const hold_key = (set_id: PresenceSetId, actor_id: Uuid): string => `${set_id} ${actor_id}`;

/** Whether `pending` is `actor_id`'s hold of `set_id`. */
const is_hold = (pending: Pending, actor_id: Uuid, set_id: PresenceSetId): boolean =>
	pending.key === set_id && pending.actor_id === actor_id && pending.kind === 'hold';

/**
 * Why holds and watches leave a set, which decides what `#remove` tells the
 * connections that lost them; the set hears each actor left with no hold as
 * `presence_left`, with no reason, whatever the departure.
 */
type Departure =
	| { kind: 'left' }
	| { kind: 'disconnected' }
	| { kind: 'evicted'; reason: EvictReason }
	| { kind: 'withdrawn' };

const departure_hold_lost = (why: Departure): PresenceHoldLostReason | null => {
	switch (why.kind) {
		case 'left':
		case 'disconnected':
			return null;
		case 'evicted':
			return why.reason;
		case 'withdrawn':
			return 'withdrawn';
	}
};

const departure_watch_ended = (why: Departure): PresenceWatchEndedReason | null =>
	why.kind === 'evicted' ? why.reason : null;

/** A `PresenceEvictTarget` as the building blocks match it. */
const to_evict_target = (target: PresenceEvictTarget): EvictTarget<PresenceSetId> => {
	switch (target.kind) {
		case 'actor':
		case 'actor_in_scope':
		case 'scope':
			return target;
		case 'actor_in_set':
			return { kind: 'actor_in_key', actor_id: target.actor_id, key: target.set_id };
		case 'set':
			return { kind: 'key', key: target.set_id };
	}
};

/** Order two ids as the Rust twin's byte order does, whatever the locale. */
const compare_ids = (a: Uuid, b: Uuid): number => (a < b ? -1 : a > b ? 1 : 0);

const ok = <T>(value: T): PresenceResult<T> => ({ ok: true, value });
const refuse = <T>(error: PresenceError): PresenceResult<T> => ({ ok: false, error });

const snapshot_of = (set_id: PresenceSetId, set: PresenceSet): PresenceSnapshot => ({
	set_id,
	seq: set.seq,
	members: set.present.map((present) => ({ actor_id: present.actor_id }))
});

/** A publish's frame, `method` with `params`, refusing the spine notifications' reserved prefixes. */
const presence_publish_frame = (method: string, params: Record<string, unknown>): string => {
	const frame = publish_frame(PRESENCE_RESERVED_METHOD_PREFIXES, method, params);
	if (!frame.ok) {
		throw new Error(
			`presence publish: the method ${JSON.stringify(method)} takes a reserved prefix of the spine's notifications`
		);
	}
	return frame.value;
};

/** An integer option of at least `min`, or its default; anything else throws. */
const resolve_count = (name: string, value: number | undefined, fallback: number, min: number) => {
	const resolved = value ?? fallback;
	if (!Number.isSafeInteger(resolved) || resolved < min) {
		throw new Error(
			`PresenceRegistry: ${name} must be an integer of at least ${min}, got ${resolved}`
		);
	}
	return resolved;
};

/**
 * The presence registry: see the module doc.
 *
 * Build one over the connection registry its WebSocket endpoint uses
 * (`new PresenceRegistry(connections, options)`); a connection id from any
 * other registry names no socket here, so its reserves refuse as
 * `connection_closed`.
 */
export class PresenceRegistry {
	/** The registry's resolved bounds. */
	readonly options: PresenceRegistryLimits;

	readonly #connections: ConnectionRegistry;
	readonly #fanout: Fanout;
	readonly #sets: Map<PresenceSetId, PresenceSet> = new Map();
	readonly #by_connection: Map<Uuid, ConnectionPresence> = new Map();
	/** Holds and watches in flight. */
	readonly #flight: Flight<PresenceSetId, PendingKind> = new Flight(MAX_POISONED_SCOPES);
	/** Each set's publish fences held or awaited (module doc, "The publish fence"). */
	readonly #fences: Map<PresenceSetId, FenceQueue> = new Map();

	/**
	 * @throws Error when a bound is not an integer in range
	 *   (`max_present_per_set` at least 1, the others at least 0)
	 */
	constructor(connections: ConnectionRegistry, options: PresenceRegistryOptions = {}) {
		this.#connections = connections;
		this.#fanout = new Fanout(connections);
		this.options = Object.freeze({
			max_present_per_set: resolve_count(
				'max_present_per_set',
				options.max_present_per_set,
				DEFAULT_PRESENCE_MAX_PRESENT_PER_SET,
				1
			),
			max_watches_per_connection: resolve_count(
				'max_watches_per_connection',
				options.max_watches_per_connection,
				DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION,
				0
			),
			max_holds_per_connection: resolve_count(
				'max_holds_per_connection',
				options.max_holds_per_connection,
				DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION,
				0
			)
		});
	}

	/**
	 * Phase one of a batch of holds by `actor_id` on one connection, all or none
	 * (module doc, "Two phases"): each of `set_ids` in flight, in order.
	 *
	 * @returns the holds in flight, in `set_ids`' order; or `connection_closed`;
	 *   or `hold_limit` when `set_ids` holds more entries than the bound,
	 *   repeats included, or the connection's holds and the sets the batch adds
	 *   for the actor (each counted once, a set it holds already not at all)
	 *   would pass the bound — nothing is reserved then
	 * @mutates this - records the holds in flight, and on the connection's first
	 *   reserve adds its one disconnect listener
	 */
	reserve_holds(
		connection_id: Uuid,
		actor_id: Uuid,
		set_ids: ReadonlyArray<PresenceSetId>
	): PresenceResult<Array<PendingPresenceHold>> {
		const conn = this.#connection_entry(connection_id);
		if (!conn) return refuse('connection_closed');
		const holds = conn.holds;
		const fits = batch_fits(
			holds.size,
			(set_id) => holds.has(hold_key(set_id, actor_id)),
			set_ids,
			this.options.max_holds_per_connection
		);
		if (!fits) return refuse('hold_limit');
		return ok(
			set_ids.map((set_id) =>
				this.#reserve('hold', connection_id, actor_id, new PendingPresenceHold(set_id))
			)
		);
	}

	/**
	 * Phase two of a batch of holds, each with its verdict: all admitted or none
	 * against the bound (module doc, "Two phases"). Consumes every hold,
	 * whatever it answers.
	 *
	 * @returns each hold in the order given, `null` for one an eviction or the
	 *   connection's own release reached in flight (or another registry's), or
	 *   one refused as full; a hold the connection already has as that actor
	 *   answers held, unchanged. Or `connection_closed` when a hold's socket
	 *   closed, or `hold_limit` when a connection's holds and the batch's
	 *   admitted holds would pass the bound — nothing is admitted then
	 * @throws Error when a verdict's `max_present` is not a non-negative integer
	 *   (a consumer's authorizer bug), checked before any hold is admitted;
	 *   every hold is consumed all the same
	 * @mutates this - records the holds
	 */
	admit_holds(holds: ReadonlyArray<PresenceHoldAdmit>): PresenceResult<Array<PresenceHeld | null>> {
		// every hold leaves flight whatever the answer
		const entries = holds.map(({ pending, scope, max_present }) => {
			const ticket = flight_handle_take(pending, this);
			const entry = ticket === null ? null : this.#flight.take(ticket);
			return entry
				? { entry, verdict: { scope: scope ?? null, max_present: max_present ?? null } }
				: null;
		});
		const budget: BatchBudget<string> = new BatchBudget();
		const admitted = admissible(
			entries,
			(verdict) => verdict.scope,
			(kind) => kind === 'hold',
			(entry) => {
				const conn = this.#by_connection.get(entry.connection_id);
				if (!conn || conn.signal.aborted) return false;
				const key = hold_key(entry.key, entry.actor_id);
				budget.add(entry.connection_id, conn.holds.has(key), key);
				return true;
			}
		);
		if (!admitted.ok) return refuse(admitted.error);
		const holding = (connection_id: Uuid): number =>
			this.#by_connection.get(connection_id)?.holds.size ?? 0;
		if (!budget.fits(this.options.max_holds_per_connection, holding)) return refuse('hold_limit');
		for (const item of admitted.value) {
			const max_present = item?.verdict.max_present ?? null;
			if (max_present !== null && !(Number.isSafeInteger(max_present) && max_present >= 0)) {
				throw new Error(
					`PresenceRegistry: max_present must be an integer of at least 0, got ${max_present}`
				);
			}
		}
		return ok(
			admitted.value.map((item) =>
				item ? this.#hold(item.entry, item.verdict.scope, item.verdict.max_present) : null
			)
		);
	}

	/**
	 * End `actor_id`'s hold of the set on the connection, and refuse that
	 * actor's holds of the set still in flight on it. The set hears
	 * `presence_left` only when that was the actor's last hold; the connection
	 * hears nothing. Another actor's hold on the same connection is untouched.
	 * Idempotent.
	 *
	 * @returns `true` when it ended or refused anything
	 * @mutates this - removes the hold, marks the holds in flight
	 */
	release(connection_id: Uuid, actor_id: Uuid, set_id: PresenceSetId): boolean {
		const conn = this.#by_connection.get(connection_id);
		if (!conn) return false;
		const held = conn.holds.has(hold_key(set_id, actor_id));
		const superseded = this.#flight.refuse_on_connection(connection_id, 'superseded', (pending) =>
			is_hold(pending, actor_id, set_id)
		);
		if (held) {
			this.#remove(
				set_id,
				(actor, hold) => actor === actor_id && hold.connection_id === connection_id,
				[],
				{ kind: 'left' }
			);
		}
		return superseded > 0 || held;
	}

	/**
	 * Whether the connection holds the set as `actor_id` — a consumer's check
	 * before it reads, so a repeated hold reads nothing.
	 */
	holds(connection_id: Uuid, actor_id: Uuid, set_id: PresenceSetId): boolean {
		return this.#by_connection.get(connection_id)?.holds.has(hold_key(set_id, actor_id)) ?? false;
	}

	/**
	 * Phase one of a batch of watches on one connection, all or none (module
	 * doc, "Two phases"): each of `set_ids` in flight, in order.
	 *
	 * @returns the watches in flight, in `set_ids`' order; or
	 *   `connection_closed`; or `watch_limit` when `set_ids` holds more entries
	 *   than the bound, repeats included, or the connection's watches and the
	 *   sets the batch adds would pass the bound — nothing is reserved then
	 * @mutates this - records the watches in flight, and on the connection's
	 *   first reserve adds its one disconnect listener
	 */
	reserve_watches(
		connection_id: Uuid,
		actor_id: Uuid,
		set_ids: ReadonlyArray<PresenceSetId>
	): PresenceResult<Array<PendingPresenceWatch>> {
		const conn = this.#connection_entry(connection_id);
		if (!conn) return refuse('connection_closed');
		const watching = conn.watches;
		const max = this.options.max_watches_per_connection;
		if (!batch_fits(watching.size, (set_id) => watching.has(set_id), set_ids, max)) {
			return refuse('watch_limit');
		}
		return ok(
			set_ids.map((set_id) =>
				this.#reserve('watch', connection_id, actor_id, new PendingPresenceWatch(set_id))
			)
		);
	}

	/**
	 * Phase two of a batch of watches, each with its verdict's scope: all
	 * admitted or none. From now on each admitted watch's connection hears its
	 * set's events and publishes. Consumes every watch, whatever it answers.
	 *
	 * @returns each watch's snapshot in the order given, `null` for one an
	 *   eviction reached in flight (or another registry's) — watching a set
	 *   already watched answers its snapshot again and takes the new actor and
	 *   scope; or `connection_closed` when a watch's socket closed; or
	 *   `watch_limit` when a connection's watches and the batch's admitted
	 *   watches would pass the bound — nothing is admitted then
	 * @mutates this - records the watches
	 */
	admit_watches(
		watches: ReadonlyArray<PresenceWatchAdmit>
	): PresenceResult<Array<PresenceSnapshot | null>> {
		const entries = watches.map(({ pending, scope }) => {
			const ticket = flight_handle_take(pending, this);
			const entry = ticket === null ? null : this.#flight.take(ticket);
			return entry ? { entry, verdict: scope ?? null } : null;
		});
		const admitted = admissible_watches(
			entries,
			(scope) => scope,
			(kind) => kind === 'watch',
			(connection_id) => this.#live_watches(connection_id),
			this.options.max_watches_per_connection
		);
		if (!admitted.ok) return refuse(admitted.error);
		return ok(admitted.value.map((item) => (item ? this.#watch(item.entry, item.verdict) : null)));
	}

	/**
	 * Stop the connection's watch of the set, telling it nothing. Idempotent. A
	 * watch still in flight is untouched — a client stops one by cancelling its
	 * request.
	 *
	 * @returns `true` when it was watching
	 */
	unwatch(connection_id: Uuid, set_id: PresenceSetId): boolean {
		const watching = this.#by_connection.get(connection_id)?.watches.has(set_id) ?? false;
		if (watching) this.#remove(set_id, () => false, [connection_id], { kind: 'left' });
		return watching;
	}

	/**
	 * End `actor_id`'s holds of `set_id` on every connection, whatever their
	 * scope, and refuse its holds of the set in flight, keeping its watches there
	 * and its watches in flight (module doc, "Departures"). Each connection that
	 * lost a hold hears `presence_hold_lost` naming the actor, with reason
	 * `withdrawn`; the set hears one `presence_left`.
	 *
	 * For a hold the actor holds by its own choice, which the consumer takes back
	 * when the actor does (a member hiding from a roster), made after that change
	 * commits, as an eviction is.
	 *
	 * @returns what it removed and refused
	 */
	withdraw(actor_id: Uuid, set_id: PresenceSetId): PresenceWithdrawn {
		const pending = this.#flight.refuse_where('revoked', (entry) =>
			is_hold(entry, actor_id, set_id)
		);
		const holds = this.#remove(set_id, (actor) => actor === actor_id, [], { kind: 'withdrawn' });
		return { holds, pending };
	}

	/**
	 * Remove the holds and watches `target` names, and refuse its holds and
	 * watches in flight (module doc, "Departures"). Each connection and actor
	 * that lost a hold hears `presence_hold_lost`, and each removed watch
	 * `presence_watch_ended`, with `reason`; the set hears `presence_left` for
	 * each actor left with no hold, with no reason.
	 *
	 * Work in flight has no scope until its verdict, so a scope target marks it
	 * instead, and its admit leaves it out when its verdict's scope is that one.
	 *
	 * @returns what it removed and reached
	 */
	evict(target: PresenceEvictTarget, reason: EvictReason): PresenceEvicted {
		const hub_target = to_evict_target(target);
		const evicted: PresenceEvicted = {
			holds: 0,
			watches: 0,
			pending: this.#flight.evict(hub_target)
		};
		const key = evict_target_key(hub_target);
		const set_ids: Array<PresenceSetId> = key === null ? [...this.#sets.keys()] : [key];
		for (const set_id of set_ids) {
			const set = this.#sets.get(set_id);
			if (!set) continue;
			const watchers = set.watchers.matching(hub_target, set_id);
			const any_hold = set.present.some((present) =>
				present.holds.some((hold) =>
					evict_target_matches(hub_target, present.actor_id, hold.scope, set_id)
				)
			);
			if (!any_hold && watchers.length === 0) continue;
			evicted.watches += watchers.length;
			evicted.holds += this.#remove(
				set_id,
				(actor, hold) => evict_target_matches(hub_target, actor, hold.scope, set_id),
				watchers,
				{ kind: 'evicted', reason }
			);
		}
		return evicted;
	}

	/**
	 * Acquire the set's publish fence, waiting out the fences held or awaited
	 * ahead of it (module doc, "The publish fence"): until it is released, every
	 * publish to the set waits.
	 *
	 * Not the consumer's recipe: a removal fences through `queue_presence_evict`,
	 * which acquires the fences and hands them to its revocation in one step, so
	 * none can be stranded. This is for test seams. Not reentrant: a second
	 * fence of a set the caller already holds waits forever.
	 *
	 * @param set_id - the set to fence
	 * @returns the fence, once held
	 * @mutates this - queues the fence on the set
	 */
	async fence(set_id: PresenceSetId): Promise<PresenceFence> {
		let queue = this.#fences.get(set_id);
		if (!queue) {
			queue = { tail: Promise.resolve(), count: 0 };
			this.#fences.set(set_id, queue);
		}
		const ahead = queue.tail;
		let settle!: () => void;
		queue.tail = new Promise<void>((resolve) => {
			settle = resolve;
		});
		queue.count++;
		await ahead;
		let released = false;
		const fences = this.#fences;
		const held = queue;
		return {
			set_id,
			release: () => {
				if (released) return;
				released = true;
				held.count--;
				if (held.count === 0 && fences.get(set_id) === held) fences.delete(set_id);
				settle();
			}
		};
	}

	/**
	 * Send the server's own notification, `method` with `params` as given, to
	 * every watcher of the set, once per connection (module doc, "Publish"),
	 * once no fence of the set is held (module doc, "The publish fence"): in
	 * the call's own step when none is held or awaited, else after every fence
	 * held or awaited when it was called. Call it after the write it announces
	 * has committed, outside any transaction: it may wait for a removal's
	 * eviction. Always await it or queue it (`queue_presence_publish`), never
	 * `void` it: a refusal is the caller's bug, and it rejects (the Rust twin
	 * returns a `PresencePublishError`), so an unawaited one is an unhandled
	 * rejection; either way nothing is sent.
	 *
	 * @param set_id - the set to publish to
	 * @param method - the notification's method, outside `PRESENCE_RESERVED_METHOD_PREFIXES`
	 * @param params - the notification's params, serialized as given
	 * @returns how many connections took the frame; `0` for a missing set
	 * @throws Error when `method` starts with one of
	 *   `PRESENCE_RESERVED_METHOD_PREFIXES`, or when `params` fail to serialize
	 *   (`JSON.stringify`'s own error), as a rejection
	 */
	async publish(
		set_id: PresenceSetId,
		method: string,
		params: Record<string, unknown>
	): Promise<number> {
		// serialized before the fence, so bad params refuse even for a missing set
		const frame = presence_publish_frame(method, params);
		// awaited only when fenced, so an unfenced publish fans out in this step
		const fenced = this.#fences.get(set_id)?.tail;
		if (fenced) await fenced;
		const set = this.#sets.get(set_id);
		return set ? this.#fanout.send_frame(new Set(set.watchers.connections()), frame) : 0;
	}

	/**
	 * `publish` to the set's watches admitted as one of `actor_ids`, once per
	 * connection, behind the set's fence alike (module doc, "Publish").
	 *
	 * @param set_id - the set to publish to
	 * @param actor_ids - the actors whose watches it reaches
	 * @param method - the notification's method, outside `PRESENCE_RESERVED_METHOD_PREFIXES`
	 * @param params - the notification's params, serialized as given
	 * @returns how many connections took the frame; `0` for a missing set or an
	 *   empty `actor_ids`
	 * @throws Error as `publish` does, checked before the set is read, so an
	 *   empty set of actors still refuses a reserved method
	 */
	async publish_to_actors(
		set_id: PresenceSetId,
		actor_ids: ReadonlySet<Uuid>,
		method: string,
		params: Record<string, unknown>
	): Promise<number> {
		const frame = presence_publish_frame(method, params);
		if (actor_ids.size === 0) return 0;
		const fenced = this.#fences.get(set_id)?.tail;
		if (fenced) await fenced;
		const set = this.#sets.get(set_id);
		return set ? this.#fanout.send_frame(new Set(set.watchers.of_actors(actor_ids)), frame) : 0;
	}

	/** Sets with a fence held or awaited. For tests, as the Rust twin's `cfg(test)` count. */
	get fenced_sets(): number {
		return this.#fences.size;
	}

	/**
	 * The actors present in the set as of its current `seq`.
	 *
	 * @returns the snapshot, or `null` when no set by that id exists (no one
	 *   present and no watches)
	 */
	snapshot(set_id: PresenceSetId): PresenceSnapshot | null {
		const set = this.#sets.get(set_id);
		return set ? snapshot_of(set_id, set) : null;
	}

	/**
	 * Drop every set, hold, and watch, telling no one, and refuse every hold and
	 * watch in flight. For a test server's reset between cases; the
	 * connections' disconnect listeners stay.
	 *
	 * @mutates this - empties the registry
	 */
	clear(): void {
		this.#sets.clear();
		this.#flight.refuse_where('revoked', () => true);
		for (const conn of this.#by_connection.values()) {
			conn.holds.clear();
			conn.watches.clear();
		}
	}

	/** Holds and watches in flight. For tests. */
	get in_flight(): number {
		return this.#flight.size;
	}

	/**
	 * Connections the registry tracks — each that reserved a hold or watch and
	 * has not closed — each holding the one disconnect listener. For tests and
	 * telemetry.
	 */
	connection_count(): number {
		return this.#by_connection.size;
	}

	/**
	 * The connection's entry, created — with its disconnect listener — on its
	 * first reserve; `null` when the connection is gone or closing.
	 */
	#connection_entry(connection_id: Uuid): ConnectionPresence | null {
		const existing = this.#by_connection.get(connection_id);
		if (existing) return existing.signal.aborted ? null : existing;
		const signal = arm_waiter(this.#connections, connection_id, (id) =>
			this.#release_connection(id)
		);
		if (!signal) return null;
		const conn: ConnectionPresence = { signal, holds: new Set(), watches: new Set() };
		this.#by_connection.set(connection_id, conn);
		return conn;
	}

	/**
	 * Release everything a closed connection holds: its holds (the set hears
	 * `presence_left` for each actor it held last), watches, and work in flight.
	 */
	#release_connection(connection_id: Uuid): void {
		const conn = this.#by_connection.get(connection_id);
		if (!conn) return;
		this.#by_connection.delete(connection_id);
		this.#flight.release_connection(connection_id);
		for (const set_id of conn.watches) {
			this.#remove(set_id, () => false, [connection_id], { kind: 'disconnected' });
		}
		const held: Set<PresenceSetId> = new Set();
		for (const key of conn.holds) held.add(key.slice(0, key.lastIndexOf(' ')));
		for (const set_id of held) {
			this.#remove(set_id, (_, hold) => hold.connection_id === connection_id, [], {
				kind: 'disconnected'
			});
		}
	}

	/** Put a hold or watch in flight, and hand `pending` its ticket. */
	#reserve<P extends PendingPresenceHold | PendingPresenceWatch>(
		kind: PendingKind,
		connection_id: Uuid,
		actor_id: Uuid,
		pending: P
	): P {
		const ticket = this.#flight.insert(connection_id, actor_id, pending.set_id, kind);
		flight_handle_set(pending, this, ticket, () => this.#flight.take(ticket));
		return pending;
	}

	/**
	 * Admit the hold `entry` asked for, on a live connection the caller checked:
	 * a hold the connection has already as that actor answers held, unchanged;
	 * a new actor past the cap answers `null`.
	 */
	#hold(
		entry: Pending,
		scope: RealtimeScope | null,
		max_present: number | null
	): PresenceHeld | null {
		const { connection_id, actor_id, key: set_id } = entry;
		const key = hold_key(set_id, actor_id);
		const conn = this.#by_connection.get(connection_id);
		if (conn?.holds.has(key)) return { set_id, joined: false };
		const hold: Hold = { connection_id, scope };
		let set = this.#sets.get(set_id);
		const present = set?.present.find((p) => p.actor_id === actor_id);
		let joined = false;
		if (present) {
			// present already: a further hold is silent, whatever the cap
			present.holds.push(hold);
		} else {
			const registry_cap = this.options.max_present_per_set;
			const cap = max_present === null ? registry_cap : Math.min(max_present, registry_cap);
			if ((set?.present.length ?? 0) >= cap) return null;
			if (!set) {
				set = { seq: 0, present: [], watchers: new Watchers() };
				this.#sets.set(set_id, set);
			}
			set.present.push({ actor_id, holds: [hold] });
			const seq = ++set.seq;
			this.#fanout.send(new Set(set.watchers.connections()), presence_joined_action_spec.method, {
				set_id,
				seq,
				member: { actor_id }
			} satisfies PresenceJoinedParams);
			joined = true;
		}
		conn?.holds.add(key);
		return { set_id, joined };
	}

	/** The keys a connection watches, `null` once it closed (or never reserved here). */
	#live_watches(connection_id: Uuid): ReadonlySet<PresenceSetId> | null {
		const conn = this.#by_connection.get(connection_id);
		return conn && !conn.signal.aborted ? conn.watches : null;
	}

	/**
	 * Record the watch `entry` asked for under `scope`, on a live connection the
	 * caller checked, and answer the set's snapshot.
	 */
	#watch(entry: Pending, scope: RealtimeScope | null): PresenceSnapshot {
		const { connection_id, actor_id, key: set_id } = entry;
		this.#by_connection.get(connection_id)?.watches.add(set_id);
		let set = this.#sets.get(set_id);
		if (!set) {
			set = { seq: 0, present: [], watchers: new Watchers() };
			this.#sets.set(set_id, set);
		}
		set.watchers.admit(connection_id, actor_id, scope);
		return snapshot_of(set_id, set);
	}

	/**
	 * Remove the holds `pick` names (by actor and hold) and the watches of
	 * `watchers` from one set, then tell everyone what `why` says (`Departure`):
	 * the remaining watchers hear `presence_left` once per actor left with no
	 * hold, each connection and actor that lost a hold hears `presence_hold_lost`
	 * once, and each removed watch `presence_watch_ended`. Deletes the set if it is
	 * left empty.
	 *
	 * @returns how many holds it removed
	 */
	#remove(
		set_id: PresenceSetId,
		pick: (actor_id: Uuid, hold: Hold) => boolean,
		watchers: ReadonlyArray<Uuid>,
		why: Departure
	): number {
		const set = this.#sets.get(set_id);
		if (!set) return 0;
		const removed_watchers = set.watchers.remove(watchers);
		const removed_holds: Array<{ connection_id: Uuid; actor_id: Uuid }> = [];
		const left: Array<Uuid> = [];
		for (const present of set.present) {
			const { actor_id } = present;
			const before = present.holds.length;
			present.holds = present.holds.filter((hold) => {
				const picked = pick(actor_id, hold);
				if (picked) removed_holds.push({ connection_id: hold.connection_id, actor_id });
				return !picked;
			});
			if (before > 0 && present.holds.length === 0) left.push(actor_id);
		}
		set.present = set.present.filter((present) => present.holds.length > 0);

		// the remaining watchers hear each actor no longer present, once
		const recipients = new Set(set.watchers.connections());
		for (const actor_id of left) {
			const seq = ++set.seq;
			this.#fanout.send(recipients, presence_left_action_spec.method, {
				set_id,
				seq,
				actor_id
			} satisfies PresenceLeftParams);
		}
		const hold_lost = departure_hold_lost(why);
		if (hold_lost !== null) {
			// once per connection and actor: a connection holds a set once as each
			// actor, so each removed hold is one of these
			const lost = [...removed_holds].sort(
				(a, b) =>
					compare_ids(a.connection_id, b.connection_id) || compare_ids(a.actor_id, b.actor_id)
			);
			for (const { connection_id, actor_id } of lost) {
				this.#fanout.send(new Set([connection_id]), presence_hold_lost_action_spec.method, {
					set_id,
					actor_id,
					reason: hold_lost
				} satisfies PresenceHoldLostParams);
			}
		}
		const watch_ended = departure_watch_ended(why);
		if (watch_ended !== null) {
			tell_watches_ended(this.#fanout, removed_watchers, presence_watch_ended_action_spec.method, {
				set_id,
				reason: watch_ended
			} satisfies PresenceWatchEndedParams);
		}
		if (set.present.length === 0 && set.watchers.is_empty) this.#sets.delete(set_id);

		for (const { connection_id, actor_id } of removed_holds) {
			this.#by_connection.get(connection_id)?.holds.delete(hold_key(set_id, actor_id));
		}
		for (const watcher of removed_watchers) {
			this.#by_connection.get(watcher.connection_id)?.watches.delete(set_id);
		}
		return removed_holds.length;
	}
}
