---
'@fuzdev/fuz_app': minor
---

break: room registry additions, each twinned in the Rust spine's `fuz_realtime::RoomRegistry`:

- `RoomRegistry.publish_to_actors(room_id, actor_ids, method, params)`: `publish` narrowed to the room's seats and watches admitted as one of `actor_ids`, once per connection; an empty set sends nothing
- `RoomEvictTarget` gains `{kind: 'actor_in_room', actor_id, room_id}`: one actor's seats, watches, and joins and watches in flight in one room, the joins refused outright as an actor or room target's are
- break: `RoomEvictReason`, `RoomLeftReason`, and `RoomSeatLostReason` gain `access_ended` (the actor keeps its place in the group but lost access to this one room); `evicted` now means removed from the group the room belongs to. A client switching exhaustively on a seat-lost, member-left, or watch-ended reason must handle it
- `_testing_room_evict` takes the `actor_in_room` target and the `access_ended` reason, and `_testing_room_publish` takes an optional `actor_ids` for a filtered publish; a backend mounting them must follow (the Rust `fuz_testing` seams do)
