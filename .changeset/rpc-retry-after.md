---
'@fuzdev/fuz_app': patch
---

feat: an HTTP RPC `rate_limited` refusal (`POST` and `GET`) answers `Retry-After: ceil(data.retry_after)`, as REST's 429 does (`jsonrpc_error_http_headers`), and the `ws_action_rate_limit` cross suite asserts it on every HTTP refusal, so a backend whose RPC 429 lacks it fails there
