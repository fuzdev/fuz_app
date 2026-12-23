---
'@fuzdev/fuz_app': patch
---

fix: make `RateLimiter.reserve` wait when `max_wait_ms` is past the longest timer delay, and make `RateLimiter.record` answer the same `retry_after` as `check` when it refuses, in-flight attempts included
