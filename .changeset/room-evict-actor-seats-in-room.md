---
"@fuzdev/fuz_app": minor
---

feat: `RoomEvictTarget` gains `actor_seats_in_room`, an actor's seats in one room alone

- `RoomRegistry.evict({kind: 'actor_seats_in_room', actor_id, room_id}, reason)` ends the actor's seats in the room on every connection and refuses its joins in flight there, while its watches of the room, and its watches in flight, stay; the seats hear `room_seat_lost` and the room `room_member_left` with `reason`, and no watch hears `room_watch_ended`
- `_testing_room_evict` accepts the target, as the Rust `fuz_testing` twin does
