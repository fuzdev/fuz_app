---
'@fuzdev/fuz_app': minor
---

feat: `RoomRegistry.publish`, a server-originated notification to everyone in a room

- `actions/room_registry.ts`: `publish(room_id, method, params)` sends the consumer's own notification to each seat's and each watcher's connection once, in one step with `evict`, and answers how many connections took it; it throws on a method under `ROOM_RESERVED_METHOD_PREFIX` (`room_`). The Rust spine's `fuz_realtime::RoomRegistry::publish` is its twin
- `_testing_room_publish` (`testing_room_publish_action_spec`, `create_testing_room_publish_action`, `TESTING_ROOM_PUBLISHED_METHOD`) on the reference spines, and a `rooms_ws` case holding the two twins to one audience
- `testing/cross_backend/spine_surface_constants.ts`: `ROOM_TESTING_BACKDOOR_METHODS` (`_testing_room_evict`, `_testing_room_publish`), the room backdoors as one list, spread into `TESTING_BACKDOOR_METHODS`
- breaking: `describe_spine_cross_suites` requires `ROOM_TESTING_BACKDOOR_METHODS` of a backend declaring `rooms`, naming each one missing, so one declaring `rooms` must now mount `_testing_room_publish`
- breaking: `TESTING_BACKDOOR_METHODS` gains `_testing_room_publish`; a backend without rooms that filtered `_testing_room_evict` out by hand should filter with `TESTING_BACKDOOR_METHODS.filter((m) => !ROOM_TESTING_BACKDOOR_METHODS.includes(m))`, which keeps up as the list grows
