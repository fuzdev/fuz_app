---
'@fuzdev/fuz_app': minor
---

feat: `ROOM_TESTING_BACKDOOR_METHODS`, the room backdoors as one list

- `testing/cross_backend/spine_surface_constants.ts`: `ROOM_TESTING_BACKDOOR_METHODS` (`_testing_room_evict`, `_testing_room_publish`) beside `TESTING_BACKDOOR_METHODS`, so a backend without rooms filters them out as a group, and `describe_spine_cross_suites` requires the list of a backend declaring `rooms`, naming each one missing
- a consumer filtering the room backdoors out of `TESTING_BACKDOOR_METHODS` by hand should switch to `TESTING_BACKDOOR_METHODS.filter((m) => !ROOM_TESTING_BACKDOOR_METHODS.includes(m))`, which keeps up as the list grows (one filtering only `_testing_room_evict` now declares `_testing_room_publish`, which its binary doesn't mount)
