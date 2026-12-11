/**
 * The room verbs over `RoomRegistry` (`actions/room_registry.ts`): join,
 * leave, send, state, watch, and unwatch, as actions a consumer mounts on a
 * WebSocket endpoint — the TS twin of the Rust spine's `fuz_actions::room`.
 *
 * `create_room_actions` returns the handlers over the specs of
 * `actions/room_action_specs.ts`. Each is WebSocket-only — mount them on a
 * `ws_endpoints` entry, never on an RPC endpoint (a room belongs to a socket;
 * the Rust spine answers them `method_not_found` over HTTP, and a handler
 * reached without a connection answers the same) — actor-required, and
 * without side effects: the registry is memory, not the database, so no
 * transaction opens for a relayed message. The registry does the work and the
 * fan-out; this module parses, bounds, authorizes, and limits.
 *
 * Seats are keyed by connection and actor: under the dispatcher's `acting`
 * selector, a leave, send, or state set acts on the acting actor's own seat,
 * never another actor's on the same socket.
 *
 * ## The consumer's seams
 *
 * - **`RoomAuthorize`** decides each join and watch: `{allow: false}` answers
 *   `room_not_found`, the same as a room that doesn't exist, so a caller
 *   learns nothing of rooms it can't enter; `{allow: true, scope,
 *   max_members}` carries the `RoomScope` the seat or watch is admitted under,
 *   for eviction, and an optional member cap below the registry's. It gets the
 *   caller's ids and the database, not the request's role grants: authority is
 *   read through the database inside the reserve window (`RoomAuthorize`'s doc).
 * - **Eviction** is the consumer calling `RoomRegistry.evict` after its own
 *   authority change commits — never before — queued with `queue_room_evict`,
 *   a revocation (`emit_revocation`): it runs on a commit, and also when the
 *   commit step fails, since that commit may have landed the change, and a
 *   seat or watch it should have ended would hear the room until its socket
 *   closed. Evicting for a change that didn't land only sends its members back
 *   to rejoin, and the authorizer reads afresh. Only the evicted connection
 *   hears why (`room_seat_lost`, `room_watch_ended`); the room hears only
 *   that a member left.
 * - **Withdrawal** is the narrower call for a seat the actor holds by its own
 *   choice beside a watch on the consumer's authority:
 *   `RoomRegistry.withdraw_seats` ends the actor's seats in one room and its
 *   joins in flight there, keeping its watches, each seat told
 *   `room_seat_lost` with reason `withdrawn`; `queue_room_withdraw` queues it
 *   as `queue_room_evict` does an eviction, a revocation.
 * - **Rate limits.** `room_join` and `room_watch` carry the per-account class
 *   (`rate_limit: 'account'`, charged by the dispatcher): each runs the
 *   consumer's database authorizer, and one account may hold many sockets.
 *   **`RoomRateLimiter`** is per connection, outside the account budget: it
 *   bounds the count of joins, sends, and state sets, and the bytes of payloads
 *   and states as each frame carries them (JSON-escaped, `json_escaped_len`),
 *   because every room-wide byte lands in each member's outbound queue
 *   (`DEFAULT_WS_OUTBOUND_QUEUE_BYTES`) and a member reading slower than its
 *   room sends is closed for the overflow. A join stays on it too, since its
 *   state and the seats it moves fan out to every member; a watch fans out
 *   nothing, so it costs only its account charge.
 * - **Credentials.** `admit_credential_types` (required) names the
 *   credential types of the two that admit, `room_join` and `room_watch`:
 *   `['session']` for rooms a leaked API token must not hear or see into,
 *   `null` for any credential. The rest take any credential: they act only on
 *   what the connection's own join or watch granted. The specs a consumer declares for its surface are
 *   `to_room_action_specs` with the same options.
 * - **`join_extra`**, a hook whose value the join answers as `extra` (`null`
 *   without one) — for what a consumer mints per seat. `create_ice_join_extra`
 *   (`actions/room_ice.ts`) is the spine's: the ICE servers a mesh's peers
 *   connect through, read from the env, with a TURN credential per seat.
 *
 * ## A join, step by step
 *
 * The dispatcher's account charge and input parse; refuse a state over the
 * registry's bound; charge the connection's limiter; `reserve_seat` (the join
 * is now reachable by evictions); the authorizer; then the request's own
 * signal — a client `cancel` of the join, or its socket closing, answers
 * `request_cancelled` — and `admit_seat`. A join whose socket closes
 * mid-authorizer keeps running here, unlike the Rust one, whose request future
 * is dropped; its admit refuses (`connection_closed`, answered
 * `request_cancelled`), so it seats nothing either way. A watch runs the same
 * steps through the watch halves, without the connection's limiter.
 *
 * ## A consumer's batch of watches
 *
 * `watch_rooms` is the watch flow as a helper, for a consumer verb that
 * watches many rooms in one request: the batch reserved together, one
 * `RoomWatchAuthorize` read for all of it, the signal, then one all-or-none
 * admit (`actions/room_registry.ts`, "Batch watches"). It answers each room's
 * occupancy, `null` for a room denied or evicted in flight. `room_watch` is
 * the same helper over one room, its `RoomAuthorize` asked once, an absent
 * room answered `room_not_found`.
 *
 * @module
 */

import type { Result } from '@fuzdev/fuz_util/result.ts';

import type { Uuid } from '../primitive_schemas.ts';
import type { Db } from '../db/db.ts';
import { jsonrpc_errors, type ThrownJsonrpcError } from '../http/jsonrpc_errors.ts';
import { emit_revocation, type EmitAfterCommitContext } from '../http/pending_effects.ts';
import { rpc_action, type ActionActorContext, type RpcAction } from './action_types.ts';
import {
	ERROR_ROOM_FULL,
	ERROR_ROOM_JOIN_SUPERSEDED,
	ERROR_ROOM_MEMBER_NOT_FOUND,
	ERROR_ROOM_NOT_FOUND,
	ERROR_ROOM_NOT_JOINED,
	ERROR_ROOM_PAYLOAD_TOO_LARGE,
	ERROR_ROOM_SEAT_MOVED,
	ERROR_ROOM_STATE_TOO_LARGE,
	ERROR_ROOM_WATCH_LIMIT,
	JSON_ESCAPE_MAX_EXPANSION,
	json_escaped_len,
	room_join_action_spec,
	room_leave_action_spec,
	room_send_action_spec,
	room_state_set_action_spec,
	room_unwatch_action_spec,
	room_watch_action_spec,
	to_room_admit_action_spec,
	type MemberId,
	type RoomActionSpecsOptions,
	type RoomEvictReason,
	type RoomId,
	type RoomOccupancy
} from './room_action_specs.ts';
import type {
	RoomError,
	RoomEvictTarget,
	RoomRegistry,
	RoomRegistryLimits,
	RoomScope,
	RoomWatchAdmit
} from './room_registry.ts';
import { utf8_length } from './transports.ts';

// -- The authorizer ---------------------------------------------------------------

/** Which access an authorizer decides: a seat (`join`), or occupancy only (`watch`). */
export type RoomAccess = 'join' | 'watch';

/**
 * What `RoomAuthorize` decides on: who asks, for which room and access.
 *
 * It carries the caller's identity, never its authority. Each field is fixed
 * for the request's life, so none can go stale between the dispatcher's
 * resolve and the authorizer's read:
 *
 * - `actor_id` — the acting actor (after the `acting` selector), the key a
 *   policy reads its grants and memberships by;
 * - `account_id` — the actor's account, which an actor never changes, for a
 *   policy keyed by account;
 * - `room_id`, `access` — the request itself.
 *
 * Whether the actor or account is still live (not soft-deleted since the
 * dispatcher resolved it) is the authorizer's to read with its grants, as any
 * live-grant read does.
 */
export interface RoomAuthorizeInput {
	readonly actor_id: Uuid;
	readonly account_id: Uuid;
	readonly room_id: RoomId;
	readonly access: RoomAccess;
}

/**
 * An authorizer's answer: `{allow: false}` is answered `room_not_found`, as a
 * missing room is; `{allow: true}` admits under `scope` (eviction's handle on
 * it), and `max_members`, a non-negative integer, lowers the registry's cap
 * for this join — a watch ignores it, and any other value is a bug the join
 * throws on (`RoomRegistry.admit_seat`).
 */
export type RoomVerdict =
	| { readonly allow: false }
	| {
			readonly allow: true;
			readonly scope?: RoomScope | null;
			readonly max_members?: number | null;
	  };

/**
 * The consumer's decision on each join and watch.
 *
 * Runs between the registry's reserve and admit, so an eviction landing while
 * it reads still reaches the request (`RoomRegistry`'s two-phase join). It
 * reads through `db`, the request's pool-level client (the specs have no side
 * effects, so there is no transaction), under READ COMMITTED, and must only
 * read. A room it doesn't know is `{allow: false}`.
 *
 * **Authority is read through `db`, inside the reserve window, never from the
 * request.** The dispatcher loads the actor's role grants before the handler
 * runs, so before the reserve: a consumer's eviction (its write committed, then
 * `RoomRegistry.evict`) landing between that load and the reserve finds no
 * join in flight to reach, and a verdict on those grants would seat the
 * evicted actor. A read after the reserve sees the committed write, or the
 * eviction reaches the join — the race closes either way. So the input carries
 * the caller's ids (`RoomAuthorizeInput`), not its grants.
 *
 * A throw is a hard failure (a query that failed), answered as it is — a
 * `ThrownJsonrpcError` with its code, anything else `internal_error`.
 */
export interface RoomAuthorize {
	readonly authorize: (input: RoomAuthorizeInput, db: Db) => RoomVerdict | Promise<RoomVerdict>;
}

/**
 * What `RoomWatchAuthorize` decides on: `RoomAuthorizeInput` for a batch of
 * watches — the caller's identity, never its authority, and the rooms, in the
 * batch's order.
 */
export interface RoomWatchAuthorizeInput {
	readonly actor_id: Uuid;
	readonly account_id: Uuid;
	readonly room_ids: ReadonlyArray<RoomId>;
}

/**
 * A consumer's decision on a batch of watches (`watch_rooms`), made with one
 * read for the whole batch where `RoomAuthorize` decides one room.
 *
 * The same contract as `RoomAuthorize`: it runs between the registry's
 * reserve and admit, reads authority through `db` inside that window and
 * never from the request, must only read, and denies a room it doesn't know.
 * It answers one verdict per room, in `input.room_ids`' order; a list of
 * another length is a bug, answered `internal_error`. A watch ignores a
 * verdict's `max_members`. A throw is a hard failure, answered as it is.
 */
export interface RoomWatchAuthorize {
	readonly authorize_watches: (
		input: RoomWatchAuthorizeInput,
		db: Db
	) => Array<RoomVerdict> | Promise<Array<RoomVerdict>>;
}

/** A `RoomAuthorize` deciding a batch of watches one room at a time: how `room_watch` runs on `watch_rooms`. */
const watch_each_room = (authorize: RoomAuthorize): RoomWatchAuthorize => ({
	authorize_watches: async ({ actor_id, account_id, room_ids }, db) => {
		const verdicts: Array<RoomVerdict> = [];
		for (const room_id of room_ids) {
			verdicts.push(
				await authorize.authorize({ actor_id, account_id, room_id, access: 'watch' }, db)
			);
		}
		return verdicts;
	}
});

/** What `watch_rooms` runs on. */
export interface WatchRoomsDeps {
	/** The registry, over the connection registry of the WebSocket endpoint the verb is mounted on. */
	readonly registry: RoomRegistry;
	readonly authorize: RoomWatchAuthorize;
}

/**
 * Watch `room_ids` on the caller's socket, all or none: the spine's watch flow
 * for a consumer verb that watches many rooms in one request (a tab following
 * every group it belongs to), as `room_watch` does one. Twin of the Rust
 * `fuz_actions::room::watch_rooms`.
 *
 * Reserves every watch (`RoomRegistry.reserve_watches`, so an eviction
 * committing from here on reaches them), asks `deps.authorize` once for the
 * batch, throws `request_cancelled` if the request was cancelled or its socket
 * closed meanwhile, then admits the allowed watches under their verdicts'
 * scopes (`RoomRegistry.admit_watches`). A repeated room is watched once and
 * answered at each place it appears; dedupe first to answer it once. An empty
 * batch reads nothing.
 *
 * The consumer's verb is actor-required and mounted on a WebSocket endpoint
 * only, as the room verbs are; `method` is its name, answered
 * `method_not_found` off a socket. It charges its own rate-limit class: the
 * spine's verbs charge `'account'` for the authorizer's read.
 *
 * @param ctx - the verb's context
 * @param method - the verb's method name
 * @param deps - the registry and the batch authorizer
 * @param room_ids - the rooms to watch
 * @returns each room's occupancy in `room_ids`' order, `null` for one denied
 *   or reached by an eviction in flight — a room the caller may not watch is
 *   simply absent (the IDOR mask)
 * @throws ThrownJsonrpcError the authorizer's own failure; `room_watch_limit`
 *   when the batch would pass the registry's per-connection bound, admitting
 *   none; `request_cancelled` when the request was cancelled or its socket
 *   closed; `internal_error` when the authorizer answered a verdict count
 *   other than the batch's
 */
export const watch_rooms = async (
	ctx: ActionActorContext,
	method: string,
	deps: WatchRoomsDeps,
	room_ids: ReadonlyArray<RoomId>
): Promise<Array<RoomOccupancy | null>> => {
	const { registry, authorize } = deps;
	if (ctx.connection_id === undefined) throw jsonrpc_errors.method_not_found(method);
	if (room_ids.length === 0) return [];
	const reserved = registry.reserve_watches(ctx.connection_id, ctx.auth.actor.id, room_ids);
	if (!reserved.ok) throw to_room_jsonrpc_error(reserved.error);
	const pending = reserved.value;
	try {
		const verdicts = await authorize.authorize_watches(
			{ actor_id: ctx.auth.actor.id, account_id: ctx.auth.account.id, room_ids },
			ctx.db
		);
		if (verdicts.length !== room_ids.length) {
			ctx.log.error(
				`[${method}] a room watch authorizer answered a verdict count other than the batch's`,
				{ rooms: room_ids.length, verdicts: verdicts.length }
			);
			throw jsonrpc_errors.internal_error('room watch authorization failed');
		}
		// a client `cancel`, or its socket closing, while the authorizer read
		if (ctx.signal.aborted) throw request_cancelled();
		// the allowed watches, each with its place in the batch
		const places: Array<number> = [];
		const allowed: Array<RoomWatchAdmit> = [];
		for (const [place, watch] of pending.entries()) {
			const verdict = verdicts[place];
			if (!verdict?.allow) continue;
			places.push(place);
			allowed.push({ pending: watch, scope: verdict.scope ?? null });
		}
		const admitted = registry.admit_watches(allowed);
		if (!admitted.ok) throw to_room_jsonrpc_error(admitted.error);
		const watched: Array<RoomOccupancy | null> = room_ids.map(() => null);
		for (const [i, place] of places.entries()) watched[place] = admitted.value[i] ?? null;
		return watched;
	} finally {
		// a no-op once admitted; otherwise the watch leaves nothing in flight
		for (const p of pending) p.withdraw();
	}
};

/**
 * What `RoomJoinExtra` gets for an admitted seat: the room and the seated
 * member's id in it, never the caller's authority (the seat was admitted on
 * the authorizer's live read).
 */
export interface RoomJoinExtraInput {
	readonly room_id: RoomId;
	readonly member_id: MemberId;
}

/**
 * A consumer's addition to every admitted join's answer, as `extra` — a JSON
 * value; `undefined` answers `extra: null`.
 */
export type RoomJoinExtra = (input: RoomJoinExtraInput) => unknown;

// -- The per-connection limiter -----------------------------------------------------

/**
 * A `RoomRateLimiter`'s budgets. Each is a bucket holding at most its maximum,
 * refilled at that maximum per `window_ms`: a burst may spend it all at once,
 * and the sustained rate is the maximum per window.
 */
export interface RoomRateLimitOptions {
	/** Joins, sends, and state sets — each costs one. */
	readonly max_requests: number;
	/**
	 * Payload and state bytes as their frames carry them (`json_escaped_len`).
	 * At least a max-size payload's and state's worst case
	 * (`JSON_ESCAPE_MAX_EXPANSION` times the registry's bound), or
	 * `create_room_actions` refuses the pair.
	 */
	readonly max_bytes: number;
	/** The refill window, in ms. */
	readonly window_ms: number;
}

/**
 * The default budgets — the Rust `DEFAULT_ROOM_RATE_LIMIT`.
 *
 * Room for a join into a full-mesh room (an offer and its candidates to every
 * member) several times over. A full burst stays under half of a reader's
 * default outbound queue (`DEFAULT_WS_OUTBOUND_QUEUE_BYTES`, 4 MiB), by
 * construction: a charge is exactly the bytes the payload or state adds to its
 * frame, and each charged request puts at most four frames in any other
 * reader's queue (for a join, which moves at most one seat: the moved seat
 * leaving, its `room_seat_lost`, the join's `room_member_joined`, and the
 * uncharged leave that later ends the new seat), so one member's burst queues
 * at most `max_bytes` plus four frames' fixed overhead per request.
 */
export const DEFAULT_ROOM_RATE_LIMIT: RoomRateLimitOptions = Object.freeze({
	max_requests: 300,
	max_bytes: 1024 * 1024,
	window_ms: 10_000
});

/**
 * The fewest connections the limiter tracks before it sweeps the full
 * buckets; it sweeps again at twice what a sweep leaves.
 */
const LIMITER_SWEEP_FLOOR = 64;

/** A charge the budgets can't cover: whole seconds, at least one, until they would. */
export interface RoomRateLimited {
	readonly retry_after: number;
}

/**
 * A connection's two buckets, as credit scaled by the window's length in ms:
 * a request costs `window_ms` credit and a byte `window_ms` credit, and each
 * elapsed ms adds the maximum.
 */
interface RoomBuckets {
	requests: number;
	bytes: number;
	at: number;
}

/** Ms until a bucket holding `have` covers `need`, refilling at `max` per ms; a need past the bucket's whole size waits a window. */
const deficit_ms = (have: number, need: number, max: number, window: number): number => {
	if (have >= need) return 0;
	if (max === 0 || need > max * window) return window;
	return (need - have) / max;
};

/**
 * The room verbs' limiter, one budget pair per connection
 * (`RoomRateLimitOptions`) — the twin of the Rust `RoomRateLimiter`.
 *
 * A connection's buckets are forgotten once full again — a full bucket is what
 * a fresh one is — so the map holds only connections that spent recently,
 * swept as it grows.
 */
export class RoomRateLimiter {
	readonly options: RoomRateLimitOptions;

	readonly #now: () => number;
	#buckets: Map<Uuid, RoomBuckets> = new Map();
	#sweep_at = 0;

	/**
	 * @param options - the budgets
	 * @param now - the monotonic clock in ms; default `performance.now`, a test
	 *   passes its own to drive the refill
	 * @throws Error when a budget is not a non-negative safe integer, or the
	 *   window is not positive
	 */
	constructor(
		options: RoomRateLimitOptions = DEFAULT_ROOM_RATE_LIMIT,
		now: () => number = () => performance.now()
	) {
		const { max_requests, max_bytes, window_ms } = options;
		for (const [name, value] of [
			['max_requests', max_requests],
			['max_bytes', max_bytes]
		] as const) {
			if (!Number.isSafeInteger(value) || value < 0) {
				throw new Error(`RoomRateLimiter: ${name} must be a non-negative integer, got ${value}`);
			}
		}
		if (!(window_ms > 0) || !Number.isFinite(window_ms)) {
			throw new Error(`RoomRateLimiter: window_ms must be positive, got ${window_ms}`);
		}
		this.options = Object.freeze({ max_requests, max_bytes, window_ms });
		this.#now = now;
	}

	/**
	 * Spend one request and `bytes` from `connection_id`'s budgets, both or
	 * neither.
	 *
	 * @returns ok, or the wait when either budget can't cover it — nothing is
	 *   spent then
	 * @mutates this - spends the connection's buckets
	 */
	charge(connection_id: Uuid, bytes: number): Result<object, RoomRateLimited> {
		const now = this.#now();
		const { max_requests, max_bytes, window_ms: window } = this.options;
		const need_requests = window;
		const need_bytes = bytes * window;
		let buckets = this.#buckets.get(connection_id);
		if (!buckets) {
			buckets = this.#full(now);
			this.#buckets.set(connection_id, buckets);
		}
		this.#refill(buckets, now);
		if (buckets.requests >= need_requests && buckets.bytes >= need_bytes) {
			buckets.requests -= need_requests;
			buckets.bytes -= need_bytes;
			this.#sweep(now);
			return { ok: true };
		}
		const wait = Math.max(
			deficit_ms(buckets.requests, need_requests, max_requests, window),
			deficit_ms(buckets.bytes, need_bytes, max_bytes, window)
		);
		return { ok: false, retry_after: Math.max(Math.ceil(wait / 1000), 1) };
	}

	/** Connections tracked — those whose buckets aren't full again. For tests. */
	tracked(): number {
		return this.#buckets.size;
	}

	#full(now: number): RoomBuckets {
		const { max_requests, max_bytes, window_ms } = this.options;
		return { requests: max_requests * window_ms, bytes: max_bytes * window_ms, at: now };
	}

	/** Credit what elapsed since the buckets were last read, up to full. */
	#refill(buckets: RoomBuckets, now: number): void {
		const full = this.#full(now);
		const elapsed = Math.max(now - buckets.at, 0);
		buckets.requests = Math.min(
			buckets.requests + elapsed * this.options.max_requests,
			full.requests
		);
		buckets.bytes = Math.min(buckets.bytes + elapsed * this.options.max_bytes, full.bytes);
		buckets.at = now;
	}

	/** Forget the connections whose buckets are full again, once the map has grown past the last sweep's mark. */
	#sweep(now: number): void {
		if (this.#buckets.size <= Math.max(this.#sweep_at, LIMITER_SWEEP_FLOOR)) return;
		const full = this.#full(now);
		for (const [connection_id, buckets] of this.#buckets) {
			this.#refill(buckets, now);
			if (buckets.requests >= full.requests && buckets.bytes >= full.bytes) {
				this.#buckets.delete(connection_id);
			}
		}
		this.#sweep_at = this.#buckets.size * 2;
	}
}

/**
 * Why a limiter can't serve a registry: it would refuse a request the
 * registry's bounds admit, forever. The twin of the Rust `RoomSpecSetError`.
 */
export type RoomLimitsError =
	/** The limiter's `max_requests` is zero. */
	| { readonly kind: 'no_request_budget' }
	/**
	 * The limiter's `max_bytes` is below what one max-size payload or state can
	 * charge (its UTF-8 bound times `JSON_ESCAPE_MAX_EXPANSION`).
	 */
	| {
			readonly kind: 'byte_budget_below_bound';
			readonly bound: 'payload' | 'state';
			readonly charge: number;
			readonly max_bytes: number;
	  };

/**
 * Check that a limiter can cover every request a registry admits.
 *
 * @returns `null` when it can, else why not
 */
export const check_room_limits = (
	registry: RoomRegistryLimits,
	limiter: RoomRateLimitOptions
): RoomLimitsError | null => {
	if (limiter.max_requests === 0) return { kind: 'no_request_budget' };
	for (const [bound, bytes] of [
		['payload', registry.max_payload_bytes],
		['state', registry.max_state_bytes]
	] as const) {
		const charge = bytes * JSON_ESCAPE_MAX_EXPANSION;
		if (charge > limiter.max_bytes) {
			return { kind: 'byte_budget_below_bound', bound, charge, max_bytes: limiter.max_bytes };
		}
	}
	return null;
};

const format_room_limits_error = (error: RoomLimitsError): string =>
	error.kind === 'no_request_budget'
		? "the room limiter's max_requests is 0, so it refuses every join, send, and state set"
		: `the room limiter's max_bytes (${error.max_bytes}) is below the worst-case charge of a ` +
			`max-size ${error.bound} (${error.charge} bytes), which it would refuse forever`;

// -- The actions --------------------------------------------------------------------

/** The capabilities the room verbs run on. */
export interface RoomActionsDeps {
	/** The registry, over the connection registry of the WebSocket endpoint the verbs are mounted on. */
	readonly registry: RoomRegistry;
	readonly authorize: RoomAuthorize;
	/**
	 * The per-connection limiter; `null` leaves the verbs unlimited — a test
	 * server's choice, not a deployment's.
	 */
	readonly limiter: RoomRateLimiter | null;
}

/**
 * Queue an eviction of `target` from `registry` with `reason` on `ctx`'s
 * post-commit queue: it runs once the request's transaction commits, and also
 * when its commit step fails (module doc, "Eviction"); a handler throw drops
 * it. How a consumer's action that takes authority away — a member removed, a
 * room deleted — ends the seats and watches admitted on it. Twin of the Rust
 * `fuz_actions::room::queue_room_evict`.
 *
 * @param ctx - the request's context, carrying its `post_commit_effects`
 * @param registry - the registry to evict from
 * @param target - what to evict
 * @param reason - what the evicted hear
 * @mutates `ctx.post_commit_effects` - appends the eviction
 */
export const queue_room_evict = (
	ctx: EmitAfterCommitContext,
	registry: RoomRegistry,
	target: RoomEvictTarget,
	reason: RoomEvictReason
): void => {
	emit_revocation(ctx, () => {
		registry.evict(target, reason);
	});
};

/**
 * Queue a withdrawal of `actor_id`'s seats in `room_id` from `registry`
 * (`RoomRegistry.withdraw_seats`) on `ctx`'s post-commit queue: it runs once
 * the request's transaction commits, and also when its commit step fails, as
 * `queue_room_evict` does; a handler throw drops it. How a consumer's action
 * that takes back a seat the actor chose — a member hiding from a roster —
 * ends those seats while the actor's watches stay. Twin of the Rust
 * `fuz_actions::room::queue_room_withdraw`.
 *
 * @param ctx - the request's context, carrying its `post_commit_effects`
 * @param registry - the registry to withdraw from
 * @param actor_id - the actor whose seats end
 * @param room_id - the room they end in
 * @mutates `ctx.post_commit_effects` - appends the withdrawal
 */
export const queue_room_withdraw = (
	ctx: EmitAfterCommitContext,
	registry: RoomRegistry,
	actor_id: Uuid,
	room_id: RoomId
): void => {
	emit_revocation(ctx, () => {
		registry.withdraw_seats(actor_id, room_id);
	});
};

/**
 * Options for `create_room_actions`: the join's `extra`, and the credential
 * types join and watch take (`RoomActionSpecsOptions`).
 */
export interface RoomActionsOptions extends RoomActionSpecsOptions {
	/** The join's `extra`; omitted answers `extra: null`. */
	readonly join_extra?: RoomJoinExtra;
}

/** `room_not_found` — the answer to a denial, a missing room, and an eviction in flight alike. */
const room_not_found = (): ThrownJsonrpcError =>
	jsonrpc_errors.not_found('room', { reason: ERROR_ROOM_NOT_FOUND });

const request_cancelled = (): ThrownJsonrpcError =>
	jsonrpc_errors.request_cancelled('request cancelled');

/**
 * The answer for a registry refusal — the codes and reasons of the Rust
 * `room_error`.
 *
 * @param error - the registry's refusal
 * @returns the error to throw
 */
export const to_room_jsonrpc_error = (error: RoomError): ThrownJsonrpcError => {
	switch (error) {
		case 'revoked':
			return room_not_found();
		// the socket is closing; nothing will read this
		case 'connection_closed':
			return request_cancelled();
		case 'join_superseded':
			return jsonrpc_errors.conflict('the join was superseded by a leave', {
				reason: ERROR_ROOM_JOIN_SUPERSEDED
			});
		case 'seat_moved':
			return jsonrpc_errors.conflict('the seat has moved', { reason: ERROR_ROOM_SEAT_MOVED });
		case 'full':
			return jsonrpc_errors.conflict('room is full', { reason: ERROR_ROOM_FULL });
		case 'not_joined':
			return jsonrpc_errors.conflict('not joined to the room', { reason: ERROR_ROOM_NOT_JOINED });
		case 'member_not_found':
			return jsonrpc_errors.not_found('room member', { reason: ERROR_ROOM_MEMBER_NOT_FOUND });
		case 'payload_too_large':
			return jsonrpc_errors.invalid_params('payload is too large', {
				reason: ERROR_ROOM_PAYLOAD_TOO_LARGE
			});
		case 'state_too_large':
			return jsonrpc_errors.invalid_params('state is too large', {
				reason: ERROR_ROOM_STATE_TOO_LARGE
			});
		case 'watch_limit':
			return jsonrpc_errors.conflict('too many watches', { reason: ERROR_ROOM_WATCH_LIMIT });
	}
};

/**
 * Build the room verbs (module doc), ready for a WebSocket endpoint's action
 * list — beside `room_notification_actions` (`actions/room_action_specs.ts`)
 * for the surface to list what the registry pushes.
 *
 * @param deps - the registry, the authorizer, and the limiter
 * @param options - the join's `extra`, and the credential types join and watch
 *   take
 * @returns the actions, over `to_room_action_specs(options)`, in its order
 * @throws Error when the limiter can never cover a request the registry's
 *   bounds admit (`check_room_limits`): no request budget, or a byte budget
 *   below a max-size payload's or state's worst-case escaped charge
 */
export const create_room_actions = (
	deps: RoomActionsDeps,
	options: RoomActionsOptions
): Array<RpcAction> => {
	const { registry, authorize, limiter } = deps;
	const { join_extra } = options;
	const watch_deps: WatchRoomsDeps = { registry, authorize: watch_each_room(authorize) };
	if (limiter) {
		const error = check_room_limits(registry.options, limiter.options);
		if (error) throw new Error(`create_room_actions: ${format_room_limits_error(error)}`);
	}

	/** The caller's socket; the verbs are WS-only, so its absence is a mount on the wrong endpoint. */
	const require_connection = (connection_id: Uuid | undefined, method: string): Uuid => {
		if (connection_id === undefined) throw jsonrpc_errors.method_not_found(method);
		return connection_id;
	};

	/** Charge the connection's limiter one request and `bytes`, as escaped. */
	const charge = (connection_id: Uuid, bytes: number): void => {
		if (!limiter) return;
		const charged = limiter.charge(connection_id, bytes);
		if (!charged.ok) {
			throw jsonrpc_errors.rate_limited('rate limited', { retry_after: charged.retry_after });
		}
	};

	return [
		rpc_action(to_room_admit_action_spec(room_join_action_spec, options), async (input, ctx) => {
			const connection_id = require_connection(ctx.connection_id, room_join_action_spec.method);
			const { room_id } = input;
			const state = input.state ?? null;
			if (state !== null && utf8_length(state) > registry.options.max_state_bytes) {
				throw to_room_jsonrpc_error('state_too_large');
			}
			charge(connection_id, state === null ? 0 : json_escaped_len(state));
			const reserved = registry.reserve_seat({
				connection_id,
				actor_id: ctx.auth.actor.id,
				room_id,
				rejoin_of: input.rejoin_of ?? null
			});
			if (!reserved.ok) throw to_room_jsonrpc_error(reserved.error);
			const pending = reserved.value;
			try {
				const verdict = await authorize.authorize(
					{
						actor_id: ctx.auth.actor.id,
						account_id: ctx.auth.account.id,
						room_id,
						access: 'join'
					},
					ctx.db
				);
				if (!verdict.allow) throw room_not_found();
				// a client `cancel` of the join, or its socket closing, while the
				// authorizer read
				if (ctx.signal.aborted) throw request_cancelled();
				const joined = registry.admit_seat(pending, {
					scope: verdict.scope ?? null,
					max_members: verdict.max_members ?? null,
					state
				});
				if (!joined.ok) throw to_room_jsonrpc_error(joined.error);
				// `extra` is always on the wire, `null` for a hook answering nothing, as in Rust
				const extra = join_extra
					? (join_extra({ room_id, member_id: joined.value.member_id }) ?? null)
					: null;
				return { ...joined.value, extra };
			} finally {
				// a no-op once admitted; otherwise the join leaves nothing in flight
				pending.withdraw();
			}
		}),
		rpc_action(room_leave_action_spec, (input, ctx) => {
			const connection_id = require_connection(ctx.connection_id, room_leave_action_spec.method);
			return { left: registry.leave(connection_id, ctx.auth.actor.id, input.room_id) };
		}),
		rpc_action(room_send_action_spec, (input, ctx) => {
			const connection_id = require_connection(ctx.connection_id, room_send_action_spec.method);
			if (utf8_length(input.payload) > registry.options.max_payload_bytes) {
				throw to_room_jsonrpc_error('payload_too_large');
			}
			charge(connection_id, json_escaped_len(input.payload));
			const sent = registry.send(
				connection_id,
				ctx.auth.actor.id,
				input.room_id,
				input.to,
				input.payload
			);
			if (!sent.ok) throw to_room_jsonrpc_error(sent.error);
			return null;
		}),
		rpc_action(room_state_set_action_spec, (input, ctx) => {
			const connection_id = require_connection(
				ctx.connection_id,
				room_state_set_action_spec.method
			);
			if (utf8_length(input.state) > registry.options.max_state_bytes) {
				throw to_room_jsonrpc_error('state_too_large');
			}
			charge(connection_id, json_escaped_len(input.state));
			const set = registry.set_state(connection_id, ctx.auth.actor.id, input.room_id, input.state);
			if (!set.ok) throw to_room_jsonrpc_error(set.error);
			return { seq: set.value };
		}),
		rpc_action(to_room_admit_action_spec(room_watch_action_spec, options), async (input, ctx) => {
			const [watched] = await watch_rooms(ctx, room_watch_action_spec.method, watch_deps, [
				input.room_id
			]);
			if (!watched) throw room_not_found();
			return watched;
		}),
		rpc_action(room_unwatch_action_spec, (input, ctx) => {
			const connection_id = require_connection(ctx.connection_id, room_unwatch_action_spec.method);
			return { unwatched: registry.unwatch(connection_id, input.room_id) };
		})
	];
};
