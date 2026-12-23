/**
 * Work in flight: an admission's two phases around a consumer's authorizer.
 *
 * A reserve puts an entry in flight (`Flight.insert`) before the authorizer
 * reads anything, and hands its caller a handle object carrying the ticket
 * (`flight_handle_set`). The admit takes the entry back out (`Flight.take`)
 * and doesn't admit it if something refused it meanwhile (`FlightRefusal`), such
 * as an eviction (`Flight.evict`) or the connection's close
 * (`Flight.release_connection`).
 *
 * A caller that never reaches the admit cancels its handle
 * (`flight_handle_cancel`, in a `finally` — the Rust ticket's drop), which
 * removes the entry, so nothing is left behind.
 *
 * Internal to the room and presence modules. Twin of the Rust spine's
 * crate-private `fuz_realtime` `hub::flight`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { RealtimeScope } from './realtime_scope.ts';
import type { EvictTarget } from './hub_target.ts';

/**
 * Why an entry in flight will be refused at its admit: `revoked` (an eviction,
 * a withdrawal, a clear, or too many scope marks reached it), `superseded`
 * (its connection's own later call overtook it, such as a leave), or
 * `connection_closed`.
 *
 * @internal
 */
export type FlightRefusal = 'revoked' | 'superseded' | 'connection_closed';

/**
 * One entry in flight: who reserved it, on which connection, at which key, and
 * the registry's own `kind` of it.
 *
 * @internal
 */
export interface FlightEntry<K, T> {
	readonly connection_id: Uuid;
	readonly actor_id: Uuid;
	readonly key: K;
	readonly kind: T;
	/** Why it will be refused at admission, once something refused it. */
	refused: FlightRefusal | null;
	/** Scopes evicted while it was in flight. */
	readonly poisoned: Array<RealtimeScope>;
}

/**
 * Whether an eviction marked `entry` with `scope`, its verdict's, while it was
 * in flight (`Flight.evict`). `false` for a `null` scope.
 *
 * @internal
 */
export const flight_entry_poisoned_by = (
	entry: FlightEntry<unknown, unknown>,
	scope: RealtimeScope | null
): boolean => scope !== null && entry.poisoned.includes(scope);

/**
 * The entries in flight, by ticket, and each connection's tickets.
 *
 * @internal
 */
export class Flight<K, T> {
	readonly #entries: Map<number, FlightEntry<K, T>> = new Map();
	readonly #by_connection: Map<Uuid, Set<number>> = new Map();
	#last_ticket = 0;
	/** The most scope marks an entry records before it is refused outright. */
	readonly #max_poisoned: number;

	constructor(max_poisoned: number) {
		this.#max_poisoned = max_poisoned;
	}

	/**
	 * Put an entry in flight.
	 *
	 * @returns its ticket
	 */
	insert(connection_id: Uuid, actor_id: Uuid, key: K, kind: T): number {
		const ticket = ++this.#last_ticket;
		let tickets = this.#by_connection.get(connection_id);
		if (!tickets) this.#by_connection.set(connection_id, (tickets = new Set()));
		tickets.add(ticket);
		this.#entries.set(ticket, {
			connection_id,
			actor_id,
			key,
			kind,
			refused: null,
			poisoned: []
		});
		return ticket;
	}

	/**
	 * Take the entry out of flight, for its admit or because its owner let it
	 * go.
	 *
	 * @returns the entry, or `null` when it is no longer in flight
	 */
	take(ticket: number): FlightEntry<K, T> | null {
		const entry = this.#entries.get(ticket);
		if (!entry) return null;
		this.#entries.delete(ticket);
		const tickets = this.#by_connection.get(entry.connection_id);
		if (tickets) {
			tickets.delete(ticket);
			if (tickets.size === 0) this.#by_connection.delete(entry.connection_id);
		}
		return entry;
	}

	/**
	 * Refuse each entry not yet refused that `pick` names, with `refusal`.
	 *
	 * @returns how many it refused
	 */
	refuse_where(refusal: FlightRefusal, pick: (entry: FlightEntry<K, T>) => boolean): number {
		let refused = 0;
		for (const entry of this.#entries.values()) {
			if (entry.refused === null && pick(entry)) {
				entry.refused = refusal;
				refused++;
			}
		}
		return refused;
	}

	/**
	 * `refuse_where` over one connection's entries.
	 *
	 * @returns how many it refused
	 */
	refuse_on_connection(
		connection_id: Uuid,
		refusal: FlightRefusal,
		pick: (entry: FlightEntry<K, T>) => boolean
	): number {
		const tickets = this.#by_connection.get(connection_id);
		if (!tickets) return 0;
		let refused = 0;
		for (const ticket of tickets) {
			const entry = this.#entries.get(ticket);
			if (entry && entry.refused === null && pick(entry)) {
				entry.refused = refusal;
				refused++;
			}
		}
		return refused;
	}

	/**
	 * The connection closed: refuse the entries it has in flight
	 * (`connection_closed`) and forget its index. An entry already refused keeps
	 * its refusal. Each entry stays until its ticket is taken.
	 */
	release_connection(connection_id: Uuid): void {
		const tickets = this.#by_connection.get(connection_id);
		if (!tickets) return;
		this.#by_connection.delete(connection_id);
		for (const ticket of tickets) {
			const entry = this.#entries.get(ticket);
			if (entry && entry.refused === null) entry.refused = 'connection_closed';
		}
	}

	/**
	 * Reach the entries `target` names: refuse those of an actor, a key, or an
	 * actor at a key. An entry's scope isn't known yet, so a `scope` target marks
	 * every entry with the scope, and an `actor_in_scope` one every entry of the
	 * actor. A mark past the registry's bound refuses the entry instead. An entry
	 * already refused is not reached.
	 *
	 * @returns how many it reached, those only marked included
	 */
	evict(target: EvictTarget<K>): number {
		let reached = 0;
		for (const entry of this.#entries.values()) {
			if (entry.refused !== null) continue;
			switch (target.kind) {
				case 'actor':
					if (entry.actor_id !== target.actor_id) continue;
					entry.refused = 'revoked';
					break;
				case 'actor_in_key':
					if (entry.actor_id !== target.actor_id || entry.key !== target.key) continue;
					entry.refused = 'revoked';
					break;
				case 'key':
					if (entry.key !== target.key) continue;
					entry.refused = 'revoked';
					break;
				case 'actor_in_scope':
					if (entry.actor_id !== target.actor_id) continue;
					this.#poison(entry, target.scope);
					break;
				case 'scope':
					this.#poison(entry, target.scope);
					break;
			}
			reached++;
		}
		return reached;
	}

	/** Entries in flight. For tests. */
	get size(): number {
		return this.#entries.size;
	}

	/** Connections with entries in the per-connection index. For tests. */
	get indexed_connections(): number {
		return this.#by_connection.size;
	}

	/** Mark `entry` with an evicted scope, refusing it once it holds the bound's marks. */
	#poison(entry: FlightEntry<K, T>, scope: RealtimeScope): void {
		if (entry.poisoned.includes(scope)) return;
		if (entry.poisoned.length >= this.#max_poisoned) {
			entry.refused = 'revoked';
		} else {
			entry.poisoned.push(scope);
		}
	}
}

/** What a handle object carries privately: its issuer, ticket, and release. */
interface FlightHandle {
	readonly issuer: object;
	readonly ticket: number;
	/** Forgets the entry in flight; `null` once cancelled or handed to an admit. */
	forget: (() => void) | null;
}

const flight_handles: WeakMap<object, FlightHandle> = new WeakMap();

/**
 * Give `handle`, the object a reserve answers, the ticket `issuer` put in
 * flight, and how to forget it.
 *
 * @internal
 */
export const flight_handle_set = (
	handle: object,
	issuer: object,
	ticket: number,
	forget: () => void
): void => {
	flight_handles.set(handle, { issuer, ticket, forget });
};

/**
 * Release `handle`'s entry in flight, once: a no-op once cancelled or handed
 * to an admit.
 *
 * @internal
 */
export const flight_handle_cancel = (handle: object): void => {
	const entry = flight_handles.get(handle);
	const forget = entry?.forget;
	if (!entry || !forget) return;
	entry.forget = null;
	forget();
};

/**
 * Take `handle`'s ticket for `issuer`'s admit, which removes the entry itself.
 *
 * @returns the ticket, or `null` when it is cancelled, spent, never set, or
 *   another issuer's — released there, as a dropped Rust ticket would be
 * @internal
 */
export const flight_handle_take = (handle: object, issuer: object): number | null => {
	const entry = flight_handles.get(handle);
	if (!entry) return null;
	if (entry.issuer !== issuer) {
		flight_handle_cancel(handle);
		return null;
	}
	if (!entry.forget) return null;
	entry.forget = null;
	return entry.ticket;
};
