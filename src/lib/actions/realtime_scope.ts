/**
 * What the room and presence registries share about eviction: the scope an
 * admission is tagged with, the reason an eviction gives, and a bound on what work
 * in flight records. Twin of the Rust `fuz_realtime` `realtime_scope`.
 *
 * @module
 */

import { literals, type Infer } from '@fuzdev/fuz_schema/schema.ts';

/**
 * A consumer's tag for the authority a seat, hold, or watch was admitted under, from
 * the authorizer's verdict — e.g. the group whose membership let the actor in.
 * Eviction targets it: when that authority changes, the consumer evicts the
 * scope, or an actor within it.
 */
export type RealtimeScope = string;

/**
 * Why the consumer evicts (`RoomRegistry.evict`, `PresenceRegistry.evict`):
 *
 * - `removed`: the actor was removed from the group the room or set belongs to, and
 *   with it from all of the group's.
 * - `access_ended`: the actor keeps its place in the group but lost access to this
 *   one room or set.
 * - `closed`: the room or presence set itself is gone. A room's seats and watches
 *   hear it as `room_closed`, a presence set's holds and watches as `closed`.
 *
 * Only the connection that lost something hears the reason, never the room or set.
 *
 * Twin of the Rust `EvictReason`.
 */
export const EvictReason = literals(['removed', 'access_ended', 'closed']);
export type EvictReason = Infer<typeof EvictReason>;

/**
 * The most distinct evicted scopes a join, hold, or watch in flight records. One
 * more refuses it, whatever its verdict's scope: a room's join or watch answers
 * `room_not_found`, and a presence set is left out of the answer. Both twins hold
 * the same bound.
 */
export const MAX_POISONED_SCOPES = 16;
