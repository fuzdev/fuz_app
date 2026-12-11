/**
 * Work in flight: an admission's two phases around a consumer's authorizer.
 * One of the building blocks a registry over the WebSocket connection registry
 * composes (`RoomRegistry`, `actions/room_registry.ts`); the twin of the Rust
 * spine's crate-private `fuz_realtime` `hub::flight`.
 *
 * A reserve puts an entry in flight (`Flight.insert`) before the authorizer
 * reads anything, and hands its caller a handle object carrying the ticket
 * (`flight_handle_set`); the admit takes the entry back out (`Flight.take`)
 * and admits it unless something refused it meanwhile. While in flight an
 * entry is reachable: an eviction that names its actor or key refuses it, one
 * that names a scope marks it (`flight_entry_poisoned_by`), since its scope is
 * the verdict's and not known yet; past the registry's bound on marks it is
 * refused outright. A closed connection refuses every entry it has in flight
 * (`Flight.release_connection`).
 *
 * A caller that never reaches the admit withdraws its handle
 * (`flight_handle_withdraw`, in a `finally` — the Rust ticket's drop), which
 * removes the entry, so nothing is left behind. A handle taken by another
 * registry's admit is withdrawn there, which releases it at the registry that
 * issued it.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { RealtimeScope } from './room_registry.ts';
import type { EvictTarget } from './hub_target.ts';

/**
 * Why an entry in flight will be refused at its admit: `revoked` (an eviction,
 * a withdrawal, a clear, or too many scope marks reached it), `superseded`
 * (its connection's own later call, a leave, overtook it), or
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
 * Whether `scope`, its verdict's, was evicted while `entry` was in flight.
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

	/**
	 * @param max_poisoned - the most scope marks an entry records
	 */
	constructor(max_poisoned: number) {
		this.#max_poisoned = max_poisoned;
	}

	/**
	 * Put an entry in flight.
	 *
	 * @returns its ticket
	 * @mutates this - records the entry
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
	 * @mutates this - removes the entry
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
	 * @mutates this - marks the entries refused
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
	 * @mutates this - marks the entries refused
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
	 * The connection closed: refuse every entry it has in flight
	 * (`connection_closed`) and forget its index. Each entry stays until its
	 * ticket is taken.
	 *
	 * @mutates this - marks the entries refused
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
	 * actor at a key, and mark those of a scope, or of an actor within it, with
	 * the scope.
	 *
	 * @returns how many it reached
	 * @mutates this - refuses or marks the entries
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
	/** Forgets the entry in flight; `null` once withdrawn or handed to an admit. */
	forget: (() => void) | null;
}

const flight_handles: WeakMap<object, FlightHandle> = new WeakMap();

/**
 * Give `handle`, the object a reserve answers, the ticket `issuer` put in
 * flight, and how to forget it.
 *
 * @internal
 * @mutates handle - attaches the ticket, privately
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
 * Release `handle`'s entry in flight, once: a no-op once withdrawn or handed
 * to an admit.
 *
 * @internal
 */
export const flight_handle_withdraw = (handle: object): void => {
	const entry = flight_handles.get(handle);
	const forget = entry?.forget;
	if (!entry || !forget) return;
	entry.forget = null;
	forget();
};

/**
 * Take `handle`'s ticket for `issuer`'s admit, which removes the entry itself.
 *
 * @returns the ticket, or `null` when it is withdrawn, spent, or another
 *   issuer's — released there, as a dropped Rust ticket would be
 * @internal
 */
export const flight_handle_take = (handle: object, issuer: object): number | null => {
	const entry = flight_handles.get(handle);
	if (!entry) return null;
	if (entry.issuer !== issuer) {
		flight_handle_withdraw(handle);
		return null;
	}
	if (!entry.forget) return null;
	entry.forget = null;
	return entry.ticket;
};
