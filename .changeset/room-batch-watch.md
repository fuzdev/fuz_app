---
'@fuzdev/fuz_app': minor
---

feat: `RoomRegistry.reserve_watches` and `admit_watches`, a batch of watches admitted all or none

- `actions/room_registry.ts`: `reserve_watches(connection_id, actor_id, room_ids)` puts every watch in flight, refusing `watch_limit` up front when the batch can't fit or holds more entries than the bound, repeats included; `admit_watches(watches)` (`RoomWatchAdmit`: `{pending, scope}`) admits them all or none against the per-connection watch bound — the connection's watches plus the rooms the batch adds, each counted once — answering each one's occupancy in order, `null` for one an eviction reached in flight. `reserve_watch` and `admit_watch` are the batch halves over one room. The Rust spine's `fuz_realtime::RoomRegistry::reserve_watches` / `admit_watches` are their twins
