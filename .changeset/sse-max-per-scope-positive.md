---
'@fuzdev/fuz_app': minor
---

break: `SseRegistry` and `create_audit_log_sse` throw for a `max_per_scope` that is not `null` or a positive integer; to migrate, pass `null` where you passed `Infinity` for no cap. `0` threw at the first subscriber with a `scope`, and `NaN` turned the cap off
