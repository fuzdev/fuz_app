---
'@fuzdev/fuz_app': minor
---

feat: `RoomRegistry.publish`, a server-originated notification to everyone in a room

- `actions/room_registry.ts`: `publish(room_id, method, params)` sends the consumer's own notification to each seat's and each watcher's connection once, in one step with `evict`, and answers how many connections took it; it throws on a method under `ROOM_RESERVED_METHOD_PREFIX` (`room_`). The Rust spine's `fuz_realtime::RoomRegistry::publish` is its twin
- `_testing_room_publish` (`testing_room_publish_action_spec`, `create_testing_room_publish_action`, `TESTING_ROOM_PUBLISHED_METHOD`) on the reference spines, and a `rooms_ws` case holding the two twins to one audience
- breaking: `describe_spine_cross_suites` throws for a backend that declares `rooms` without mounting `_testing_room_publish`
- breaking: `TESTING_BACKDOOR_METHODS` gains `_testing_room_publish`, so a backend that derives its declared backdoors from it and doesn't mount the room backdoors filters this one out too
