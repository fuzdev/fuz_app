/**
 * Watchers: who follows a key without holding a place there, one per
 * connection. One of the building blocks a registry over the WebSocket
 * connection registry composes (`RoomRegistry`, `PresenceRegistry`); the twin
 * of the Rust spine's crate-private `fuz_realtime` `hub::watchers`.
 *
 * A watch is the connection's, whichever actor last asked for it: watching a
 * key again takes the new actor and scope. The bound on a connection's
 * watches is a batch's (`actions/hub_batch.ts`).
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { RealtimeScope } from './realtime_scope.ts';
import type { Fanout } from './hub_fanout.ts';
import { evict_target_matches, type EvictTarget } from './hub_target.ts';

/**
 * One connection's watch of a key.
 *
 * @internal
 */
export interface Watcher {
	readonly connection_id: Uuid;
	/** The actor that last asked for it. */
	actor_id: Uuid;
	/** The authority it was admitted under, for eviction. */
	scope: RealtimeScope | null;
}

/**
 * A key's watchers, one per connection, in the order they first watched.
 *
 * @internal
 */
export class Watchers {
	#watchers: Array<Watcher> = [];

	/**
	 * Record the connection's watch, or take the new actor and scope for the
	 * watch it already holds.
	 *
	 * @mutates this - records the watch
	 */
	admit(connection_id: Uuid, actor_id: Uuid, scope: RealtimeScope | null): void {
		const watcher = this.#watchers.find((w) => w.connection_id === connection_id);
		if (watcher) {
			watcher.actor_id = actor_id;
			watcher.scope = scope;
		} else {
			this.#watchers.push({ connection_id, actor_id, scope });
		}
	}

	/**
	 * Remove the watches of `connection_ids`.
	 *
	 * @returns the removed watches
	 * @mutates this - removes them
	 */
	remove(connection_ids: ReadonlyArray<Uuid>): Array<Watcher> {
		const removed = this.#watchers.filter((w) => connection_ids.includes(w.connection_id));
		this.#watchers = this.#watchers.filter((w) => !connection_ids.includes(w.connection_id));
		return removed;
	}

	/** Whether no connection watches the key. */
	get is_empty(): boolean {
		return this.#watchers.length === 0;
	}

	/** Every watcher's connection. */
	*connections(): Generator<Uuid> {
		for (const watcher of this.#watchers) yield watcher.connection_id;
	}

	/** The connections of the watches admitted as one of `actor_ids`. */
	*of_actors(actor_ids: ReadonlySet<Uuid>): Generator<Uuid> {
		for (const watcher of this.#watchers) {
			if (actor_ids.has(watcher.actor_id)) yield watcher.connection_id;
		}
	}

	/** The connections of the watches at `key` that `target` names. */
	matching<K>(target: EvictTarget<K>, key: K): Array<Uuid> {
		return this.#watchers
			.filter((w) => evict_target_matches(target, w.actor_id, w.scope, key))
			.map((w) => w.connection_id);
	}
}

/**
 * Tell each of `removed` its watch ended: `method` with `params`, to each
 * watcher's connection alone.
 *
 * @internal
 */
export const tell_watches_ended = (
	fanout: Fanout,
	removed: ReadonlyArray<Watcher>,
	method: string,
	params: unknown
): void => {
	for (const watcher of removed) fanout.send(new Set([watcher.connection_id]), method, params);
};
