/**
 * The rules of a batch that reserves, then admits: the bound on what a
 * connection holds, and which entries the admit may still take (`admissible`).
 *
 * The bound holds for the whole batch, at its reserve (`batch_fits`) and again at
 * its admit (`BatchBudget`), so a batch past it is refused whole. It counts what
 * the connection holds plus the keys the batch adds: a repeated key once, a key
 * already held not at all.
 *
 * Internal to the room and presence modules. Twin of the Rust spine's
 * crate-private `fuz_realtime` `hub::batch`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { RealtimeScope } from './realtime_scope.ts';
import { flight_entry_poisoned_by, type FlightEntry } from './hub_flight.ts';

/**
 * Whether a batch reserving `keys` fits a connection holding `held` of what
 * the bound counts, `holds` naming the keys it holds already, under the bound
 * `max`. A batch of more than `max` entries doesn't fit either, repeats
 * included, so repeats can't swell what is in flight.
 *
 * @internal
 */
export const batch_fits = <K>(
	held: number,
	holds: (key: K) => boolean,
	keys: ReadonlyArray<K>,
	max: number
): boolean => {
	const added: Set<K> = new Set();
	for (const key of keys) {
		if (!holds(key)) added.add(key);
	}
	return keys.length <= max && held + added.size <= max;
};

/**
 * The keys a batch's admitted entries add to each connection, checked against
 * the bound once the batch is read.
 *
 * @internal
 */
export class BatchBudget<K> {
	readonly #added: Map<Uuid, Set<K>> = new Map();

	/** Count `key` on a connection, unless it holds it already. */
	add(connection_id: Uuid, held: boolean, key: K): void {
		if (held) return;
		let keys = this.#added.get(connection_id);
		if (!keys) this.#added.set(connection_id, (keys = new Set()));
		keys.add(key);
	}

	/**
	 * Whether every connection's holdings, `held` of each, plus what the batch
	 * adds stay within `max`.
	 */
	fits(max: number, held: (connection_id: Uuid) => number): boolean {
		for (const [connection_id, keys] of this.#added) {
			if (held(connection_id) + keys.size > max) return false;
		}
		return true;
	}
}

/**
 * One entry of a batch, taken out of flight with its verdict.
 *
 * @internal
 */
export interface BatchEntry<K, T, A> {
	readonly entry: FlightEntry<K, T>;
	readonly verdict: A;
}

/**
 * The entries of a batch, taken out of flight with their verdicts, that its
 * admit may still admit, each at its place: `null` where the entry was already
 * gone, is not of the kind `is_kind` admits, was refused in flight by anything
 * but its connection's close, or was marked with its verdict's scope. `live`
 * answers whether an entry's connection is still open, and may count the entry
 * against the batch's bound as it does.
 *
 * @returns the admissible entries at their places, or `connection_closed`
 *   when an entry's connection closed, refusing the batch. An entry something
 *   else refused before the close doesn't refuse it.
 * @internal
 */
export const admissible = <K, T, A>(
	entries: ReadonlyArray<BatchEntry<K, T, A> | null>,
	scope_of: (verdict: A) => RealtimeScope | null,
	is_kind: (kind: T) => boolean,
	live: (entry: FlightEntry<K, T>) => boolean
):
	| { ok: true; value: Array<BatchEntry<K, T, A> | null> }
	| { ok: false; error: 'connection_closed' } => {
	const admitted: Array<BatchEntry<K, T, A> | null> = [];
	for (const item of entries) {
		if (!item || !is_kind(item.entry.kind)) {
			admitted.push(null);
			continue;
		}
		const { entry, verdict } = item;
		if (entry.refused === 'connection_closed') return { ok: false, error: 'connection_closed' };
		if (entry.refused !== null || flight_entry_poisoned_by(entry, scope_of(verdict))) {
			admitted.push(null);
			continue;
		}
		if (!live(entry)) return { ok: false, error: 'connection_closed' };
		admitted.push(item);
	}
	return { ok: true, value: admitted };
};

/**
 * The watches of a batch that its admit may take: those `admissible` keeps,
 * unless they take a connection past `max` (`BatchBudget`). `watches_of` answers
 * the keys a connection watches, `null` once it closed.
 *
 * @returns the admissible watches at their places, or `connection_closed`
 *   as `admissible` answers it, or `watch_limit` when a connection's
 *   watches and those the batch adds would pass `max` — nothing is admitted
 *   then
 * @internal
 */
export const admissible_watches = <K, T, A>(
	entries: ReadonlyArray<BatchEntry<K, T, A> | null>,
	scope_of: (verdict: A) => RealtimeScope | null,
	is_watch: (kind: T) => boolean,
	watches_of: (connection_id: Uuid) => ReadonlySet<K> | null,
	max: number
):
	| { ok: true; value: Array<BatchEntry<K, T, A> | null> }
	| { ok: false; error: 'connection_closed' | 'watch_limit' } => {
	const budget: BatchBudget<K> = new BatchBudget();
	const admitted = admissible(entries, scope_of, is_watch, (entry) => {
		const watches = watches_of(entry.connection_id);
		if (!watches) return false;
		budget.add(entry.connection_id, watches.has(entry.key), entry.key);
		return true;
	});
	if (!admitted.ok) return admitted;
	if (!budget.fits(max, (connection_id) => watches_of(connection_id)?.size ?? 0)) {
		return { ok: false, error: 'watch_limit' };
	}
	return admitted;
};
