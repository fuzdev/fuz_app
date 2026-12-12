/**
 * What the realtime registries share about authority: the scope a seat, hold,
 * or watch was admitted under (`RealtimeScope`), why a consumer evicts
 * (`EvictReason`), and the bound on scope evictions one admission in flight
 * records (`MAX_POISONED_SCOPES`). `RoomRegistry` and `PresenceRegistry` both
 * take them; the twin of the Rust `fuz_realtime` `realtime_scope`.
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
 * Why the consumer evicts (`RoomRegistry.evict`, `PresenceRegistry.evict`),
 * which only the connection that lost something hears — a room's seat as its
 * `RoomSeatLostReason` and watch as its `RoomWatchEndedReason`, a presence
 * set's hold as its `PresenceHoldLostReason` and watch as its
 * `PresenceWatchEndedReason` — and the room or set never: `removed` (the
 * actor was removed from the group the room or set belongs to, and with it
 * from all of the group's), `access_ended` (the actor keeps its place in the
 * group but lost access to this one room or set), `closed` (the room or
 * presence set itself is gone). Each side keeps its own wire word for `closed`: a room's seats and
 * watches hear `room_closed`, a presence set's holds and watches `closed`.
 * Twin of the Rust `EvictReason`.
 */
export const EvictReason = literals(['removed', 'access_ended', 'closed']);
export type EvictReason = Infer<typeof EvictReason>;

/**
 * The most scope evictions one join, hold, or watch in flight records; past it
 * it is refused outright, whatever its verdict's scope.
 *
 * A client sees what any eviction of its request in flight answers: a room's
 * join or watch is refused as if the room were missing (`room_not_found` from
 * the verbs), a presence set is left out of the answer. It trips only when more distinct scopes than this are evicted during
 * one authorizer read. Both twins hold the same bound.
 */
export const MAX_POISONED_SCOPES = 16;
