---
'@fuzdev/fuz_app': patch
---

fix: `SseRegistry` and `create_audit_log_sse` throw for a `max_per_scope` that is not `null` or a positive integer, where `0` threw at the first subscriber with a `scope`, `NaN` turned the cap off, and `Infinity` was taken as no cap (pass `null`)
