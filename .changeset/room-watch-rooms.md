---
'@fuzdev/fuz_app': minor
---

feat: `watch_rooms`, the spine's watch flow for a consumer verb that watches many rooms at once

- `actions/room_actions.ts`: `watch_rooms(ctx, method, deps, room_ids)` (`WatchRoomsDeps`: `{registry, authorize}`) reserves the batch, asks a `RoomWatchAuthorize` once for every room (`authorize_watches(input, db)`, `RoomWatchAuthorizeInput`: `{actor_id, account_id, room_ids}`, one `RoomVerdict` per room), then admits the allowed watches all or none, answering each room's occupancy in order, `null` for a room denied or evicted in flight. `room_watch` runs on it over one room. The Rust spine's `fuz_actions::room::watch_rooms` is its twin
- `room_watch` reads its request's signal before it answers a denial, so a watch denied after the client cancelled it (or its socket closed) answers `request_cancelled` where it answered `room_not_found`; both twins alike
