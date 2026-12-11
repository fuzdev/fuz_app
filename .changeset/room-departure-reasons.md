---
"@fuzdev/fuz_app": minor
---

break: a room tells who left, never why; only the connection that lost a seat or watch hears why, and `RoomRegistry.withdraw_seats` ends seats an actor chose

- breaking: `room_member_left` carries no `reason`: `{room_id, seq, member_id}`, whatever the departure (a leave, a disconnect, a move, an eviction, a withdrawal), so a room never learns of a member's moderation, its hiding, or the room it moved to. `RoomLeftReason` is deleted, and `RoomListener.member_left` takes the member id alone
- breaking: `room_seat_lost`'s `RoomSeatLostReason` is `moved` (with `moved_to`), `removed`, `access_ended`, `room_closed`, or `withdrawn`; `room_watch_ended` carries its own `RoomWatchEndedReason`: `removed`, `access_ended`, or `room_closed`
- breaking: `RoomEvictReason`, what `RoomRegistry.evict` and `queue_room_evict` take, renames `evicted` to `removed` (`removed`, `access_ended`, `room_closed`); each removed seat hears it as its `RoomSeatLostReason`, each removed watch as its `RoomWatchEndedReason`
- `RoomRegistry.withdraw_seats(actor_id, room_id)` ends an actor's seats in one room on every connection and refuses its joins in flight there, while its watches of the room, and its watches in flight, stay; each seat hears `room_seat_lost` with reason `withdrawn`, and the room `room_member_left`. It answers `RoomWithdrawn` (`{seats, pending}`). For a seat the actor holds by its own choice beside a watch on the consumer's authority (a member appearing online in a group whose room their tabs watch). `queue_room_withdraw(ctx, registry, actor_id, room_id)` queues it as a revocation, as `queue_room_evict` does an eviction
- breaking: `RoomUnseatedReason` follows `RoomSeatLostReason` (`left`, `disconnected`, `closed`, or a seat-lost reason, `withdrawn` among them); `RoomClient` rejoins only a seat lost to a disconnect, and `RoomState.watch_ended` is a `RoomWatchEndedReason`
- breaking: `_testing_room_evict` takes `reason` `removed`, `access_ended`, or `room_closed`; the new `_testing_room_withdraw` (`{actor_id, room_id}`, `testing_room_withdraw_action_spec` and `create_testing_room_withdraw_action`) calls `withdraw_seats` and joins `ROOM_TESTING_BACKDOOR_METHODS`, so a backend declaring `rooms` mounts it too, as the Rust `fuz_testing::create_testing_room_withdraw_action_spec` twin does
