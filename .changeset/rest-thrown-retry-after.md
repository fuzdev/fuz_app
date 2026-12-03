---
'@fuzdev/fuz_app': patch
---

fix: a REST handler that throws `rate_limited` with a `data.retry_after` answers `Retry-After: ceil(retry_after)`, as a returned `route_fail` and the RPC 429 do
