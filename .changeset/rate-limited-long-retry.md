---
'@fuzdev/fuz_app': patch
---

fix: cap the wait `RoomClient` and `PresenceClient` take from a `rate_limited` refusal's `retry_after` at the longest timer delay, where a longer one retried at once
