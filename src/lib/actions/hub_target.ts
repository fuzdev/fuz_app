/**
 * What an eviction names: an actor, a key (a room or a presence set), a scope,
 * or an actor within one of those — and whether it names a holding (a seat, a
 * hold, a watch) of an
 * actor, admitted under a scope, at a key. One of the building blocks a
 * registry over the WebSocket connection registry composes (`RoomRegistry`,
 * `PresenceRegistry`); the twin of the Rust spine's crate-private
 * `fuz_realtime` `hub::target`.
 *
 * A registry's public target converts into `EvictTarget`, so the work in
 * flight (`Flight.evict`, `actions/hub_flight.ts`), the watchers
 * (`Watchers.matching`, `actions/hub_watchers.ts`), and the registry's own
 * holdings all match it the same way.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { RealtimeScope } from './realtime_scope.ts';

/**
 * What an eviction removes, over a registry's key `K`.
 *
 * @internal
 */
export type EvictTarget<K> =
	/** Every holding of an actor. */
	| { readonly kind: 'actor'; readonly actor_id: Uuid }
	/** An actor's holdings admitted under one scope. */
	| { readonly kind: 'actor_in_scope'; readonly actor_id: Uuid; readonly scope: RealtimeScope }
	/** An actor's holdings at one key, whatever their scope. */
	| { readonly kind: 'actor_in_key'; readonly actor_id: Uuid; readonly key: K }
	/** Every holding at a key. */
	| { readonly kind: 'key'; readonly key: K }
	/** Every holding admitted under a scope. */
	| { readonly kind: 'scope'; readonly scope: RealtimeScope };

/**
 * Whether `target` names a holding of `actor_id`, admitted under `scope`, at
 * `key`.
 *
 * @internal
 */
export const evict_target_matches = <K>(
	target: EvictTarget<K>,
	actor_id: Uuid,
	scope: RealtimeScope | null,
	key: K
): boolean => {
	switch (target.kind) {
		case 'actor':
			return actor_id === target.actor_id;
		case 'actor_in_scope':
			return actor_id === target.actor_id && scope === target.scope;
		case 'actor_in_key':
			return actor_id === target.actor_id && key === target.key;
		case 'key':
			return key === target.key;
		case 'scope':
			return scope === target.scope;
	}
};

/**
 * The one key `target` names, or `null` when it reaches every key.
 *
 * @internal
 */
export const evict_target_key = <K>(target: EvictTarget<K>): K | null =>
	target.kind === 'actor_in_key' || target.kind === 'key' ? target.key : null;
