/**
 * The frontend side of presence sets: `PresenceClient` keeps, for each set a
 * page watches or holds, a reactive `PresenceSetState` — who is present, as
 * of the set's `seq`, and where the connection's watch and hold stand — over
 * the WS-only `presence_*` verbs and the `presence_*` notifications the
 * server pushes (`actions/presence_action_specs.ts`). The presence twin of
 * `RoomClient` (`actions/room_client.svelte.ts`).
 *
 * ## Desired state, converged one request at a time
 *
 * `PresenceSetState.watch`, `unwatch`, `hold`, and `release` record what the
 * page wants; one runner per client then sends whatever requests close the
 * gap, one at a time, in batches of at most `PRESENCE_SET_IDS_MAX` sets. The
 * server dispatches a socket's requests concurrently, so an unwatch sent
 * right after a watch of the same set could otherwise reach the registry
 * first and leave the set watched. Each step sends, in order: what's owed the
 * server (an unwatch, then a release, of a set the page let go of while the
 * connection watched or held it, or whose answer came after it was let go
 * of), then the holds wanted, then the watches wanted. A burst converges: a
 * set unwatched and watched again while its watch is in flight sends that one
 * watch. While the socket is down nothing is sent and the wants wait for it.
 *
 * Every verb runs untracked, so a page may call `watch` or `hold` from an
 * `$effect` (with `unwatch` or `release` in its teardown) without the effect
 * depending on the set state the verb reads and writes. Each verb is also a
 * retry: it clears its own kind's refusal, denial, and end, so a page calls
 * it on intent (a set gained, a push saying the actor is shown again), never
 * on every run of an effect that would undo a denial.
 *
 * Listeners are isolated: one that throws is logged and the others still hear
 * the event, and the answer or notification that called it carries on.
 *
 * ## What an answer says
 *
 * A watch answers a snapshot for each set it admitted; a set left out is one
 * the caller may not watch (the server's mask), and a hold's answer names the
 * sets it holds, so a set left out is one the caller may not hold, or whose
 * cap refused a new actor. A set left out stays wanted, marked denied
 * (`watch_denied`, `hold_denied`), and isn't asked again on this connection.
 * A batch refused whole is kept in each set's `watch_error` or `hold_error`
 * (the server admits none of a refused batch). A transient refusal
 * (`rate_limited`, `internal_error`, `service_unavailable`, `timeout`,
 * `queue_overflow`) is retried on a backoff that doubles from
 * `retry_delay_ms` to `retry_delay_max_ms`, waits at least a `rate_limited`
 * refusal's `retry_after`, and starts again at the first after any answer
 * that isn't a refusal; owed unwatches and releases still go out while it
 * waits. Any other refusal — past the connection's bound
 * (`presence_watch_limit`, `presence_hold_limit`), a credential the verb
 * doesn't take, invalid params — would only be refused again on this
 * connection, so its sets are denied as a set left out is. An unwatch or
 * release refused is forgotten: the worst it leaves is a set heard and not
 * shown, or a slot of the connection's bound held until the next connection.
 *
 * ## The connection's bounds
 *
 * The server bounds what one connection watches and holds, and refuses whole
 * a batch that would pass the bound. The client is told the bound
 * (`PresenceClientOptions.max_watches_per_connection` and
 * `max_holds_per_connection`, by default the server's defaults; a consumer
 * whose server sets others passes them, since a bound told too high meets
 * the server's refusal of the whole batch) and sizes each batch to the room
 * the connection has left: what it watches (or holds) live is counted
 * against the bound, and the batch takes the wanted sets in the order the client made them, up to that
 * room. A set the answer leaves out takes no room, so the next batch takes
 * the next set made. Once no room is left, every set still wanted is denied
 * without a request, with the refusal the server would answer
 * (`presence_watch_limit`, `presence_hold_limit`) in its `watch_error` or
 * `hold_error`, as a refusal at the limit is. Room freed later (an unwatch,
 * a release, an end) is not taken on its own: a page that wants a denied set
 * calls `watch` or `hold` again, and the next connection asks afresh.
 *
 * ## `seq`
 *
 * Every `presence_joined` and `presence_left` carries its set's `seq`, and a
 * watch answers the set as of a `seq`. Events can arrive before that answer
 * (the watch is admitted before its answer is sent), so while a set's watch
 * is in flight they are buffered; the snapshot is applied, then the buffer
 * replays, dropping every event at or below its `seq`. Once a set is live, an
 * event at or below the last applied `seq` is dropped. An event for a set the
 * client isn't watching, nor has a watch of in flight, is dropped, so a late
 * one never waits for a snapshot of a set since gone, whose `seq` starts
 * again at zero.
 *
 * ## Ends, and reconnects
 *
 * `presence_watch_ended` ends a watch the server took (an eviction): the set
 * stops wanting it, and a page that wants it back calls `watch` again. A
 * hold the server ended (`presence_hold_lost`, an eviction or a withdrawal)
 * stays wanted but isn't held again on this connection, as a denial isn't
 * asked again there: `hold_lost` gates it until the next connection or the
 * next `hold`. The next connection holds again and the server decides,
 * reading its authority afresh — a hold it still refuses is left out and
 * denied — so a tab whose socket was down when the actor was shown again
 * (and missed the consumer's push saying so) still comes back. An end or loss
 * heard while that set's watch or hold is in flight is held until the
 * answer, and ends it as it lands; a loss heard on a connection gone before
 * its answer went with that connection. A socket that closes loses every
 * watch and hold with it; each wanted one is taken again on the next
 * connection, with fresh denials. `watching_since` is a token, a number that
 * only grows, given by each watch answer that admits the set, or `null` while
 * it isn't watched: a view that reads the set's group through another channel
 * catches up once it changes, since only then is everything published there
 * certain to reach it.
 *
 * The client learns of a new connection through `PresenceRpc.connection`,
 * as `RoomClient` does: its constructor makes an `$effect.root` whose effect
 * reads it and calls `sync_connection`, and `dispose` ends it. On the server
 * the compiler makes `$effect.root` a no-op; `sync_connection` stays public
 * for that case and for tests, and runs on its own before each request and
 * notification.
 *
 * ```ts
 * const presence = new PresenceClient(create_presence_rpc(socket));
 * // among the RPC client's `receive` handlers:
 * ...to_presence_notification_handlers((method, params) => presence.receive(method, params))
 * ```
 *
 * One client serves one actor (`PresenceClientOptions.acting`), and one
 * socket: the server keeps one watch per connection and set whatever the
 * actor, so a second client on the socket would end this one's watches.
 * `dispose` unwatches and releases every set, for a clean teardown.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { parse, type Infer, type Schema } from '@fuzdev/fuz_schema/schema.ts';
import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';

import type { Uuid } from '../primitive_schemas.ts';
import type { JsonrpcErrorObject } from '../http/jsonrpc.ts';
import { JSONRPC_ERROR_CODES, jsonrpc_error_messages } from '../http/jsonrpc_errors.ts';
import { is_presence_notification_method, type PresenceRpc } from './presence_rpc.ts';
import { error_data_reason, rate_limited_wait_ms, type WsRpcResult } from './ws_request_rpc.ts';
import {
	DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION,
	DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION,
	ERROR_PRESENCE_HOLD_LIMIT,
	ERROR_PRESENCE_WATCH_LIMIT,
	PRESENCE_SET_IDS_MAX,
	PresenceHoldLostParams,
	PresenceJoinedParams,
	PresenceLeftParams,
	PresenceWatchEndedParams,
	type PresenceHoldLostReason,
	type PresenceMember,
	type PresenceSetIdsOutput,
	type PresenceSetId,
	type PresenceSnapshot,
	type PresenceWatchEndedReason,
	type PresenceWatchOutput
} from './presence_action_specs.ts';

/** The first wait before a refused watch or hold is sent again, in milliseconds. */
export const DEFAULT_PRESENCE_RETRY_DELAY_MS = 2_000;

/** The longest wait between tries of a watch or hold that keeps being refused, in milliseconds. */
export const DEFAULT_PRESENCE_RETRY_DELAY_MAX_MS = 60_000;

/** Options for `PresenceClient`. */
export interface PresenceClientOptions {
	/**
	 * The actor every verb acts as, on a multi-actor account (the `acting`
	 * selector); omitted, the account's one actor; an account with several is
	 * refused as `actor_required`. With it set, a `presence_hold_lost` naming
	 * another actor (a hold the same connection made as another of the
	 * account's actors) is not this client's.
	 */
	acting?: Uuid;
	/** Where dispatch diagnostics go; `null` or omitted, nowhere. */
	log?: Logger | null;
	/** `setTimeout`, for a refused batch's backoff; omitted, the global. */
	set_timeout?: (callback: () => void, ms: number) => unknown;
	/** `clearTimeout`, given what `set_timeout` returned; omitted, the global. */
	clear_timeout?: (handle: unknown) => void;
	/** The first backoff after a refusal. Default `DEFAULT_PRESENCE_RETRY_DELAY_MS`. */
	retry_delay_ms?: number;
	/** The longest backoff. Default `DEFAULT_PRESENCE_RETRY_DELAY_MAX_MS`. */
	retry_delay_max_ms?: number;
	/**
	 * The server's bound on one connection's watches, a non-negative integer:
	 * its `PresenceRegistryOptions.max_watches_per_connection`. Default
	 * `DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION`.
	 */
	max_watches_per_connection?: number;
	/**
	 * The server's bound on one connection's holds, a non-negative integer:
	 * its `PresenceRegistryOptions.max_holds_per_connection`. Default
	 * `DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION`.
	 */
	max_holds_per_connection?: number;
}

/**
 * A subscriber to the client's sets' changes a consumer routes rather than
 * reads: each gets the set's state, already updated.
 */
export interface PresenceClientListener {
	/** A watch answer admitted the set: its members hold the snapshot, and `watching_since` is new. */
	watched?: (set: PresenceSetState) => void;
	/** The server ended the set's watch; it is no longer wanted. */
	watch_ended?: (set: PresenceSetState, reason: PresenceWatchEndedReason) => void;
	/** The server ended the set's hold; it stays wanted, and is held again on the next connection. */
	hold_lost?: (set: PresenceSetState, reason: PresenceHoldLostReason) => void;
}

/** A buffered or live presence event. */
type PresenceEvent =
	| { method: 'presence_joined'; params: PresenceJoinedParams }
	| { method: 'presence_left'; params: PresenceLeftParams };

/** What a `PresenceSetState`'s verbs call on its client. */
interface PresenceSetHost {
	watch: (set_id: PresenceSetId) => Promise<void>;
	unwatch: (set_id: PresenceSetId) => Promise<void>;
	hold: (set_id: PresenceSetId) => Promise<void>;
	release: (set_id: PresenceSetId) => Promise<void>;
}

/** A set's bookkeeping the runner keeps beside its reactive state. */
interface PresenceSetRecord {
	readonly state: PresenceSetState;
	/** Events that arrived while the set's watch was in flight. */
	buffer: Array<PresenceEvent>;
	watch_in_flight: boolean;
	hold_in_flight: boolean;
	unwatch_owed: boolean;
	release_owed: boolean;
	/** A watch end heard while the watch was in flight, for its answer. */
	watch_ended_in_flight: PresenceWatchEndedReason | null;
	/** A hold loss heard while the hold was in flight, for its answer. */
	hold_lost_in_flight: PresenceHoldLostReason | null;
}

/** Whether a set wants a hold the connection may still ask for. */
const wants_hold = ({ state }: PresenceSetRecord): boolean =>
	state.want_hold && !state.held && !state.hold_denied && state.hold_lost === null;

/** Whether a set wants a watch the connection may still ask for. */
const wants_watch = ({ state }: PresenceSetRecord): boolean =>
	state.want_watch && !state.watching && !state.watch_denied;

/**
 * The refusals worth asking again on the same connection: the rest would be
 * refused again there, so their sets are denied until the next one.
 */
const TRANSIENT_REFUSAL_CODES: ReadonlySet<number> = new Set([
	JSONRPC_ERROR_CODES.rate_limited,
	JSONRPC_ERROR_CODES.internal_error,
	JSONRPC_ERROR_CODES.service_unavailable,
	JSONRPC_ERROR_CODES.timeout,
	JSONRPC_ERROR_CODES.queue_overflow
]);

/**
 * The refusal a set is denied with when the connection has no room left under
 * its bound: the one the server answers a batch past it.
 */
const past_limit_error = (kind: 'watch' | 'hold'): JsonrpcErrorObject =>
	kind === 'watch'
		? jsonrpc_error_messages.conflict('too many watches', { reason: ERROR_PRESENCE_WATCH_LIMIT })
		: jsonrpc_error_messages.conflict('too many holds', { reason: ERROR_PRESENCE_HOLD_LIMIT });

/** A bound option: a non-negative integer, or its default; anything else throws. */
const resolve_bound = (name: string, value: number | undefined, fallback: number): number => {
	const resolved = value ?? fallback;
	if (!Number.isSafeInteger(resolved) || resolved < 0) {
		throw new Error(`PresenceClient: ${name} must be an integer of at least 0, got ${resolved}`);
	}
	return resolved;
};

/**
 * One presence set as the client sees it: who is present (through a watch),
 * and where the connection's watch and hold stand. Built by
 * `PresenceClient.set`; every verb records a want and lets the client's runner
 * converge on it (see the module doc). The fields are written by the client.
 */
export class PresenceSetState {
	readonly set_id: PresenceSetId;

	/** The actors present, in the order they became present, each once; empty while not watched. */
	members: ReadonlyArray<PresenceMember> = $state.raw([]);
	/** The last applied `seq`, `null` while not watched. */
	seq: number | null = $state.raw(null);
	/** Whether a watch is live — the server admitted it on this connection and hasn't ended it. */
	watching: boolean = $state.raw(false);
	/**
	 * The token of the answer that admitted the watch on this connection, which
	 * grows with each new one, or `null` while not watched.
	 */
	watching_since: number | null = $state.raw(null);
	/** Whether a hold is live — the server admitted it on this connection and hasn't ended it. */
	held: boolean = $state.raw(false);
	/** Whether a watch is wanted. */
	want_watch: boolean = $state.raw(false);
	/** Whether a hold is wanted. */
	want_hold: boolean = $state.raw(false);
	/**
	 * Whether this connection gave up on the watch: an answer left the set out,
	 * refused its batch other than transiently, or the connection had no room
	 * left under its bound. Cleared by the next connection and the next
	 * `watch`.
	 */
	watch_denied: boolean = $state.raw(false);
	/** Whether this connection gave up on the hold, as `watch_denied` is for the watch. */
	hold_denied: boolean = $state.raw(false);
	/** The last refusal of a watch; `null` once one is admitted, and cleared by the next `watch`. */
	watch_error: JsonrpcErrorObject | null = $state.raw(null);
	/** The last refusal of a hold; `null` once one is admitted, and cleared by the next `hold`. */
	hold_error: JsonrpcErrorObject | null = $state.raw(null);
	/** Why the server last ended the watch; cleared by the next `watch`. */
	watch_ended: PresenceWatchEndedReason | null = $state.raw(null);
	/**
	 * Why the server ended the hold on this connection, which then holds it no
	 * more; cleared by the next connection and the next `hold`.
	 */
	hold_lost: PresenceHoldLostReason | null = $state.raw(null);

	readonly #host: PresenceSetHost;

	/** Built by `PresenceClient.set`. */
	constructor(host: PresenceSetHost, set_id: PresenceSetId) {
		this.#host = host;
		this.set_id = set_id;
	}

	/**
	 * Whether the set's group is heard: watched on this connection, or wanted
	 * and not given up on there, so a consumer drops a late push for a set it
	 * let go of. A getter, not a `$derived`, as `RoomState.seat_status` is.
	 */
	get hears(): boolean {
		return this.watching || (this.want_watch && !this.watch_denied);
	}

	/** Whether `actor_id` is present, as the watch last told it. */
	is_present(actor_id: Uuid): boolean {
		return this.members.some((m) => m.actor_id === actor_id);
	}

	/**
	 * Want a watch: the set's snapshot, then who joins and leaves. Clears the
	 * watch's denial, refusal, and end, so it asks again.
	 *
	 * @returns resolves once the client's requests have settled
	 */
	watch(): Promise<void> {
		return untrack(() => this.#host.watch(this.set_id));
	}

	/**
	 * Stop wanting the watch: the members are dropped at once, and the server
	 * hears a `presence_unwatch` once the socket allows.
	 *
	 * @returns resolves once the client's requests have settled
	 */
	unwatch(): Promise<void> {
		return untrack(() => this.#host.unwatch(this.set_id));
	}

	/**
	 * Want a hold: the acting actor present in the set while this connection
	 * holds it. Clears the hold's denial, refusal, and loss, so it asks again.
	 *
	 * @returns resolves once the client's requests have settled
	 */
	hold(): Promise<void> {
		return untrack(() => this.#host.hold(this.set_id));
	}

	/**
	 * Stop wanting the hold; the server hears a `presence_release` once the
	 * socket allows.
	 *
	 * @returns resolves once the client's requests have settled
	 */
	release(): Promise<void> {
		return untrack(() => this.#host.release(this.set_id));
	}
}

/**
 * The presence sets one page watches and holds over one socket, for one
 * actor. See the module doc for the wiring: the client follows the connection
 * on its own, and `receive` takes the RPC client's presence notifications.
 */
export class PresenceClient {
	readonly rpc: PresenceRpc;
	readonly acting: Uuid | undefined;
	readonly log: Logger | null;

	/** Every set this client has touched, by id. */
	readonly sets: SvelteMap<PresenceSetId, PresenceSetState> = new SvelteMap();

	/** Whether `dispose` was called; the verbs then do nothing. */
	disposed: boolean = $state.raw(false);

	readonly #records: Map<PresenceSetId, PresenceSetRecord> = new Map();
	readonly #listeners: Set<PresenceClientListener> = new Set();
	readonly #host: PresenceSetHost;
	readonly #set_timeout: (callback: () => void, ms: number) => unknown;
	readonly #clear_timeout: (handle: unknown) => void;
	readonly #retry_delay_min: number;
	readonly #retry_delay_max: number;
	readonly #max_watches: number;
	readonly #max_holds: number;
	/** Ends the effect that follows `rpc.connection`. */
	readonly #stop_following: () => void;

	/** The connection the watches and holds live on. */
	#connection: object | null = null;
	/** The last token `watching_since` was given. */
	#tokens = 0;
	#retry_timer: unknown = null;
	#retry_delay: number;
	#running = false;
	#dirty = false;
	#idle_waiters: Array<() => void> = [];

	constructor(rpc: PresenceRpc, options?: PresenceClientOptions) {
		this.rpc = rpc;
		this.acting = options?.acting;
		this.log = options?.log ?? null;
		this.#set_timeout = options?.set_timeout ?? ((callback, ms) => setTimeout(callback, ms));
		this.#clear_timeout =
			options?.clear_timeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
		this.#retry_delay_min = options?.retry_delay_ms ?? DEFAULT_PRESENCE_RETRY_DELAY_MS;
		this.#retry_delay_max = options?.retry_delay_max_ms ?? DEFAULT_PRESENCE_RETRY_DELAY_MAX_MS;
		this.#retry_delay = this.#retry_delay_min;
		this.#max_watches = resolve_bound(
			'max_watches_per_connection',
			options?.max_watches_per_connection,
			DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION
		);
		this.#max_holds = resolve_bound(
			'max_holds_per_connection',
			options?.max_holds_per_connection,
			DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION
		);
		this.#host = {
			watch: (set_id) => this.#watch(set_id),
			unwatch: (set_id) => this.#unwatch(set_id),
			hold: (set_id) => this.#hold(set_id),
			release: (set_id) => this.#release(set_id)
		};
		// follow the connection, so a close and a reopen in one batch are still seen;
		// on the server the compiler makes this a no-op
		this.#stop_following = $effect.root(() => {
			$effect(() => this.sync_connection());
		});
	}

	/**
	 * The set by id, created on first use. As with `RoomClient.room`, a
	 * `$derived` that makes the set and reads its state in one expression never
	 * updates: ask in one and read in another, or make the set beforehand.
	 *
	 * @returns the set's state
	 */
	set(set_id: PresenceSetId): PresenceSetState {
		const existing = this.sets.get(set_id);
		if (existing) return existing;
		// untracked, so a reaction may make a set without writing state it tracks
		return untrack(() => {
			const state = new PresenceSetState(this.#host, set_id);
			this.#records.set(set_id, {
				state,
				buffer: [],
				watch_in_flight: false,
				hold_in_flight: false,
				unwatch_owed: false,
				release_owed: false,
				watch_ended_in_flight: null,
				hold_lost_in_flight: null
			});
			this.sets.set(set_id, state);
			return state;
		});
	}

	/**
	 * Whether the client hears `set_id` (`PresenceSetState.hears`), read
	 * untracked and making no set, so a consumer can gate a push for a set it
	 * never touched.
	 */
	hears(set_id: PresenceSetId): boolean {
		return untrack(() => this.#records.get(set_id)?.state.hears ?? false);
	}

	/**
	 * Drop a set the client no longer needs: only when nothing is wanted of it,
	 * nothing is live, and no request of it is in flight or owed; otherwise a
	 * no-op. A later `set` makes it afresh.
	 *
	 * @returns whether the set was dropped
	 */
	forget(set_id: PresenceSetId): boolean {
		return untrack(() => {
			const record = this.#records.get(set_id);
			if (!record) return false;
			const { state } = record;
			if (
				state.want_watch ||
				state.want_hold ||
				state.watching ||
				state.held ||
				record.watch_in_flight ||
				record.hold_in_flight ||
				record.unwatch_owed ||
				record.release_owed
			) {
				return false;
			}
			this.#records.delete(set_id);
			this.sets.delete(set_id);
			return true;
		});
	}

	/**
	 * Subscribe to the sets' changes a consumer routes.
	 *
	 * @returns the remover
	 */
	add_listener(listener: PresenceClientListener): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/**
	 * Read `PresenceRpc.connection`, and when it changed since the last read,
	 * drop every watch and hold the old connection held (each wanted one is
	 * taken again), then converge over the new one. The client's own effect
	 * calls it whenever the connection changes, and it runs on its own before
	 * each request and notification; only `rpc.connection` is read tracked.
	 *
	 * @mutates this - every set, when the connection changed
	 */
	sync_connection(): void {
		const connection = this.rpc.connection;
		untrack(() => this.#sync(connection));
	}

	/**
	 * Take a pushed notification. A presence notification is parsed with its
	 * params schema and routed to its set; one for a set this client doesn't
	 * hold is dropped, as is any other method.
	 *
	 * @param method - the notification's method
	 * @param params - its params, unparsed
	 */
	receive(method: string, params: unknown): void {
		if (!is_presence_notification_method(method)) return;
		if (this.disposed) return;
		untrack(() => {
			this.sync_connection();
			switch (method) {
				case 'presence_joined': {
					const p = this.#parse(method, PresenceJoinedParams, params);
					const record = p && this.#records.get(p.set_id);
					if (record) this.#event(record, { method, params: p });
					break;
				}
				case 'presence_left': {
					const p = this.#parse(method, PresenceLeftParams, params);
					const record = p && this.#records.get(p.set_id);
					if (record) this.#event(record, { method, params: p });
					break;
				}
				case 'presence_watch_ended': {
					const p = this.#parse(method, PresenceWatchEndedParams, params);
					const record = p && this.#records.get(p.set_id);
					if (record) this.#watch_ended(record, p.reason);
					break;
				}
				case 'presence_hold_lost': {
					const p = this.#parse(method, PresenceHoldLostParams, params);
					if (!p || (this.acting !== undefined && p.actor_id !== this.acting)) break;
					const record = this.#records.get(p.set_id);
					if (record) this.#hold_lost(record, p.reason);
					break;
				}
			}
		});
	}

	/**
	 * Unwatch and release every set, stop following the connection, then
	 * refuse further use. The requests still go out: each syncs the connection
	 * on its own.
	 *
	 * @returns resolves once the requests have been answered (or the socket is down)
	 * @mutates this - sets `disposed`
	 */
	dispose(): Promise<void> {
		return untrack(() => {
			if (this.disposed) return Promise.resolve();
			this.disposed = true;
			this.#stop_following();
			this.#clear_retry();
			for (const record of this.#records.values()) {
				record.state.want_watch = false;
				record.state.want_hold = false;
				this.#release_watch(record);
				this.#release_hold(record);
			}
			this.#kick();
			return this.#settled();
		});
	}

	// -- The verbs ----------------------------------------------------------------

	#watch(set_id: PresenceSetId): Promise<void> {
		const record = this.#records.get(set_id);
		if (!record || this.disposed) return Promise.resolve();
		const { state } = record;
		state.want_watch = true;
		state.watch_denied = false;
		state.watch_error = null;
		state.watch_ended = null;
		this.#kick();
		return this.#settled();
	}

	#unwatch(set_id: PresenceSetId): Promise<void> {
		const record = this.#records.get(set_id);
		if (!record) return Promise.resolve();
		record.state.want_watch = false;
		this.#release_watch(record);
		this.#kick();
		return this.#settled();
	}

	#hold(set_id: PresenceSetId): Promise<void> {
		const record = this.#records.get(set_id);
		if (!record || this.disposed) return Promise.resolve();
		const { state } = record;
		state.want_hold = true;
		state.hold_denied = false;
		state.hold_error = null;
		state.hold_lost = null;
		this.#kick();
		return this.#settled();
	}

	#release(set_id: PresenceSetId): Promise<void> {
		const record = this.#records.get(set_id);
		if (!record) return Promise.resolve();
		record.state.want_hold = false;
		this.#release_hold(record);
		this.#kick();
		return this.#settled();
	}

	/** Give up a live watch here, owing the server a `presence_unwatch`. */
	#release_watch(record: PresenceSetRecord): void {
		if (!record.state.watching) return;
		record.unwatch_owed = true;
		this.#stop_watching(record);
	}

	/** Give up a live hold here, owing the server a `presence_release`. */
	#release_hold(record: PresenceSetRecord): void {
		if (!record.state.held) return;
		record.state.held = false;
		record.release_owed = true;
	}

	// -- Inbound ------------------------------------------------------------------

	#event(record: PresenceSetRecord, event: PresenceEvent): void {
		const { state } = record;
		if (state.seq === null) {
			if (record.watch_in_flight) record.buffer.push(event);
			return;
		}
		const { seq } = event.params;
		if (seq <= state.seq) return;
		state.seq = seq;
		if (event.method === 'presence_joined') {
			const { member } = event.params;
			state.members = [...state.members.filter((m) => m.actor_id !== member.actor_id), member];
		} else {
			const { actor_id } = event.params;
			state.members = state.members.filter((m) => m.actor_id !== actor_id);
		}
	}

	#watch_ended(record: PresenceSetRecord, reason: PresenceWatchEndedReason): void {
		if (!record.state.watching) {
			// the answer admitting it may still be on its way
			if (record.watch_in_flight) record.watch_ended_in_flight = reason;
			return;
		}
		this.#end_watch(record, reason);
	}

	#hold_lost(record: PresenceSetRecord, reason: PresenceHoldLostReason): void {
		if (!record.state.held) {
			// the answer admitting it may still be on its way
			if (record.hold_in_flight) record.hold_lost_in_flight = reason;
			return;
		}
		this.#lose_hold(record, reason);
	}

	#end_watch(record: PresenceSetRecord, reason: PresenceWatchEndedReason): void {
		const { state } = record;
		state.want_watch = false;
		state.watch_ended = reason;
		this.#stop_watching(record);
		this.#emit('watch_ended', state, reason);
	}

	/** The server ended the hold: still wanted, but not held again on this connection. */
	#lose_hold(record: PresenceSetRecord, reason: PresenceHoldLostReason): void {
		const { state } = record;
		state.held = false;
		state.hold_lost = reason;
		this.#emit('hold_lost', state, reason);
	}

	/** Nothing is live: forget the members and the stream position. */
	#stop_watching(record: PresenceSetRecord): void {
		const { state } = record;
		state.watching = false;
		state.watching_since = null;
		state.seq = null;
		state.members = [];
		record.buffer = [];
	}

	#apply_snapshot(record: PresenceSetRecord, snapshot: PresenceSnapshot): void {
		// a watch is applied only while not watching, so nothing live is behind it
		const { state } = record;
		state.seq = snapshot.seq;
		state.members = snapshot.members;
	}

	#replay_buffer(record: PresenceSetRecord): void {
		const buffered = record.buffer;
		record.buffer = [];
		for (const event of buffered) this.#event(record, event);
	}

	/**
	 * Call each listener's `name` handler, catching and logging a throw, so one
	 * listener can't stop the others or the answer that emitted.
	 */
	#emit<K extends keyof PresenceClientListener>(
		name: K,
		...args: Parameters<NonNullable<PresenceClientListener[K]>>
	): void {
		for (const listener of this.#listeners) {
			const handler = listener[name] as ((...a: typeof args) => void) | undefined;
			if (!handler) continue;
			try {
				handler.apply(listener, args);
			} catch (error) {
				this.log?.error('[presence_client] listener failed:', name, error);
			}
		}
	}

	// -- The connection -------------------------------------------------------------

	#sync(connection: object | null): void {
		if (connection === this.#connection) return;
		const previous = this.#connection;
		this.#connection = connection;
		// a new connection is a fresh budget
		this.#clear_retry();
		this.#retry_delay = this.#retry_delay_min;
		if (previous !== null) {
			for (const record of this.#records.values()) this.#connection_lost(record);
		}
		if (connection !== null && !this.disposed) this.#kick();
	}

	/** The connection the watch and hold lived on is gone, and the server released both. */
	#connection_lost(record: PresenceSetRecord): void {
		const { state } = record;
		record.unwatch_owed = false;
		record.release_owed = false;
		state.held = false;
		state.watch_denied = false;
		state.hold_denied = false;
		// a loss lasts its connection: the next one asks, and the server decides
		state.hold_lost = null;
		this.#stop_watching(record);
	}

	/** The open connection, after a sync, or `null` while the socket is down. */
	#live_connection(): object | null {
		this.sync_connection();
		return this.#connection;
	}

	/** Whether `connection` closed since the request on it went out. */
	#lost(connection: object): boolean {
		return this.#live_connection() !== connection;
	}

	#clear_retry(): void {
		if (this.#retry_timer === null) return;
		this.#clear_timeout(this.#retry_timer);
		this.#retry_timer = null;
	}

	/**
	 * Wait the current backoff, or a `rate_limited` refusal's `retry_after` when
	 * longer, doubling the backoff for the next, then run again.
	 */
	#back_off(error: JsonrpcErrorObject): void {
		if (this.disposed) return;
		const delay = this.#retry_delay;
		this.#retry_delay = Math.min(delay * 2, this.#retry_delay_max);
		this.#retry_timer = this.#set_timeout(
			() => {
				this.#retry_timer = null;
				this.#kick();
			},
			Math.max(delay, rate_limited_wait_ms(error) ?? 0)
		);
	}

	// -- The runner ---------------------------------------------------------------

	#settled(): Promise<void> {
		if (!this.#running) return Promise.resolve();
		return new Promise((resolve) => this.#idle_waiters.push(resolve));
	}

	#kick(): void {
		if (this.#running) {
			this.#dirty = true;
			return;
		}
		void this.#run();
	}

	async #run(): Promise<void> {
		this.#running = true;
		try {
			for (;;) {
				this.#dirty = false;
				const connection = this.#live_connection();
				if (connection === null) break;
				// nothing to send answers at once, so an idle runner stops in the caller's step
				const step = this.#step(connection);
				const sent = step === false ? false : await step;
				if (!sent && !this.#dirty) break;
			}
		} catch (error) {
			this.log?.error('[presence_client] runner failed:', error);
		} finally {
			this.#running = false;
			const waiters = this.#idle_waiters;
			this.#idle_waiters = [];
			for (const resolve of waiters) resolve();
		}
	}

	/**
	 * The first sets matching `pick`, in the order they were made, at most
	 * `max` of them and `PRESENCE_SET_IDS_MAX`.
	 */
	#batch(
		pick: (record: PresenceSetRecord) => boolean,
		max: number = PRESENCE_SET_IDS_MAX
	): Array<PresenceSetRecord> {
		const batch: Array<PresenceSetRecord> = [];
		const size = Math.min(max, PRESENCE_SET_IDS_MAX);
		if (size <= 0) return batch;
		for (const record of this.#records.values()) {
			if (!pick(record)) continue;
			batch.push(record);
			if (batch.length === size) break;
		}
		return batch;
	}

	/**
	 * The room the connection has left under its bound for `kind`: the bound
	 * less what it watches or holds live. Nothing is in flight while the runner
	 * steps, and what's owed the server went out before the step reads this.
	 */
	#room(kind: 'watch' | 'hold'): number {
		let live = 0;
		for (const { state } of this.#records.values()) {
			if (kind === 'watch' ? state.watching : state.held) live++;
		}
		return (kind === 'watch' ? this.#max_watches : this.#max_holds) - live;
	}

	/**
	 * Deny every set matching `pick`: the connection has no room left for
	 * `kind`, so each is refused as the server would refuse a batch past it.
	 */
	#deny_past_limit(pick: (record: PresenceSetRecord) => boolean, kind: 'watch' | 'hold'): void {
		let denied = 0;
		for (const record of this.#records.values()) {
			if (!pick(record)) continue;
			const { state } = record;
			if (kind === 'watch') {
				state.watch_denied = true;
				state.watch_error = past_limit_error(kind);
			} else {
				state.hold_denied = true;
				state.hold_error = past_limit_error(kind);
			}
			denied++;
		}
		if (denied > 0) {
			this.log?.warn(
				`[presence_client] at the connection's ${kind} limit (${kind === 'watch' ? this.#max_watches : this.#max_holds}), denied:`,
				denied
			);
		}
	}

	/**
	 * Send the one request that most closes the gap, if any: what's owed the
	 * server, then the holds, then the watches.
	 *
	 * @returns whether one was sent, or `false` at once when there is none to send
	 */
	#step(connection: object): Promise<boolean> | false {
		const unwatch = this.#batch((r) => r.unwatch_owed);
		if (unwatch.length) return this.#send_end(connection, 'presence_unwatch', unwatch);
		const release = this.#batch((r) => r.release_owed);
		if (release.length) return this.#send_end(connection, 'presence_release', release);
		if (this.disposed || this.#retry_timer !== null) return false;
		const hold_room = this.#room('hold');
		if (hold_room > 0) {
			const hold = this.#batch(wants_hold, hold_room);
			if (hold.length) return this.#send_hold(connection, hold);
		} else {
			this.#deny_past_limit(wants_hold, 'hold');
		}
		const watch_room = this.#room('watch');
		if (watch_room > 0) {
			const watch = this.#batch(wants_watch, watch_room);
			if (watch.length) return this.#send_watch(connection, watch);
		} else {
			this.#deny_past_limit(wants_watch, 'watch');
		}
		return false;
	}

	async #send_end(
		connection: object,
		method: 'presence_unwatch' | 'presence_release',
		batch: Array<PresenceSetRecord>
	): Promise<boolean> {
		for (const record of batch) {
			if (method === 'presence_unwatch') record.unwatch_owed = false;
			else record.release_owed = false;
		}
		const result = await this.rpc[method]({
			set_ids: batch.map((r) => r.state.set_id),
			acting: this.acting
		});
		// refused or not, it's forgotten: the worst left is a set heard and not shown
		if (!result.ok && !this.#lost(connection)) {
			this.log?.warn(`[presence_client] ${method} refused:`, result.error);
		}
		return true;
	}

	async #send_hold(connection: object, batch: Array<PresenceSetRecord>): Promise<boolean> {
		for (const record of batch) {
			record.hold_in_flight = true;
			record.hold_lost_in_flight = null;
		}
		let result: WsRpcResult<PresenceSetIdsOutput>;
		try {
			result = await this.rpc.presence_hold({
				set_ids: batch.map((r) => r.state.set_id),
				acting: this.acting
			});
		} catch (error) {
			for (const record of batch) record.hold_in_flight = false;
			throw error;
		}
		// each record stays in flight until it's handled, so a listener's `forget`
		// of a later one in the batch refuses rather than orphan what it's owed
		const lost_in_flight = batch.map((record) => {
			const lost = record.hold_lost_in_flight;
			record.hold_lost_in_flight = null;
			return lost;
		});
		// a loss heard on a connection since gone went with it: the next one holds again
		if (this.#lost(connection)) {
			for (const record of batch) record.hold_in_flight = false;
			return true;
		}
		if (!result.ok) {
			for (const record of batch) record.hold_in_flight = false;
			return this.#refused(batch, result.error, 'hold');
		}
		this.#retry_delay = this.#retry_delay_min;
		const held = new Set(result.value.set_ids);
		batch.forEach((record, i) => {
			record.hold_in_flight = false;
			const { state } = record;
			if (!held.has(state.set_id)) {
				if (state.want_hold) state.hold_denied = true;
				return;
			}
			if (!state.want_hold) {
				// released while the hold was in flight
				record.release_owed = true;
				return;
			}
			state.held = true;
			state.hold_error = null;
			// told before its answer: the hold ended as soon as it was admitted
			const lost = lost_in_flight[i]!;
			if (lost !== null) this.#lose_hold(record, lost);
		});
		return true;
	}

	async #send_watch(connection: object, batch: Array<PresenceSetRecord>): Promise<boolean> {
		for (const record of batch) {
			record.watch_in_flight = true;
			record.watch_ended_in_flight = null;
		}
		let result: WsRpcResult<PresenceWatchOutput>;
		try {
			result = await this.rpc.presence_watch({
				set_ids: batch.map((r) => r.state.set_id),
				acting: this.acting
			});
		} catch (error) {
			for (const record of batch) record.watch_in_flight = false;
			throw error;
		}
		// each record stays in flight until it's handled, so a listener's `forget`
		// of a later one in the batch refuses rather than orphan what it's owed
		const ended_in_flight = batch.map((record) => {
			const ended = record.watch_ended_in_flight;
			record.watch_ended_in_flight = null;
			return ended;
		});
		if (this.#lost(connection)) {
			for (const record of batch) {
				record.watch_in_flight = false;
				if (record.state.seq === null) record.buffer = [];
			}
			if (!result.ok) return true;
			// the server ended a watch before the connection closed: never watched again
			const admitted = new Set(result.value.snapshots.map((s) => s.set_id));
			batch.forEach((record, i) => {
				const ended = ended_in_flight[i]!;
				if (ended !== null && admitted.has(record.state.set_id) && record.state.want_watch) {
					record.state.want_watch = false;
					record.state.watch_ended = ended;
					this.#emit('watch_ended', record.state, ended);
				}
			});
			return true;
		}
		if (!result.ok) {
			for (const record of batch) {
				record.watch_in_flight = false;
				record.buffer = [];
			}
			return this.#refused(batch, result.error, 'watch');
		}
		this.#retry_delay = this.#retry_delay_min;
		const token = ++this.#tokens;
		const snapshots: Map<string, PresenceSnapshot> = new Map(
			result.value.snapshots.map((s) => [s.set_id, s])
		);
		batch.forEach((record, i) => {
			record.watch_in_flight = false;
			const { state } = record;
			const snapshot = snapshots.get(state.set_id);
			if (!snapshot) {
				record.buffer = [];
				if (state.want_watch) state.watch_denied = true;
				return;
			}
			if (!state.want_watch) {
				// unwatched while the watch was in flight
				record.unwatch_owed = true;
				record.buffer = [];
				return;
			}
			this.#apply_snapshot(record, snapshot);
			state.watching = true;
			state.watching_since = token;
			state.watch_error = null;
			this.#replay_buffer(record);
			this.#emit('watched', state);
			// told before its answer: the watch ended as soon as it was admitted
			const ended = ended_in_flight[i]!;
			if (ended !== null && state.watching) this.#end_watch(record, ended);
		});
		return true;
	}

	/**
	 * A batch refused whole: a transient refusal waits out the backoff; any
	 * other denies its sets until the next connection.
	 *
	 * @returns whether to keep stepping now
	 */
	#refused(
		batch: Array<PresenceSetRecord>,
		error: JsonrpcErrorObject,
		kind: 'watch' | 'hold'
	): boolean {
		const transient = TRANSIENT_REFUSAL_CODES.has(error.code);
		for (const { state } of batch) {
			if (kind === 'watch') {
				if (!state.want_watch) continue;
				state.watch_error = error;
				if (!transient) state.watch_denied = true;
			} else {
				if (!state.want_hold) continue;
				state.hold_error = error;
				if (!transient) state.hold_denied = true;
			}
		}
		if (!transient) {
			const limit = kind === 'watch' ? ERROR_PRESENCE_WATCH_LIMIT : ERROR_PRESENCE_HOLD_LIMIT;
			if (error_data_reason(error) === limit) {
				this.log?.warn(`[presence_client] at the connection's ${kind} limit`);
			} else {
				this.log?.warn(`[presence_client] ${kind} refused, denied on this connection:`, error);
			}
			return true;
		}
		this.log?.warn(`[presence_client] ${kind} refused:`, error);
		this.#back_off(error);
		return false;
	}

	#parse<S extends Schema>(method: string, schema: S, params: unknown): Infer<S> | null {
		const parsed = parse(schema, params);
		if (!parsed.ok) {
			this.log?.warn('[presence_client] malformed notification:', method);
			return null;
		}
		return parsed.value;
	}
}
