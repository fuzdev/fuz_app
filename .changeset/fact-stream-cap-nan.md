---
'@fuzdev/fuz_app': patch
---

fix: `PgFactStore.put_stream` refuses a body when `max_bytes` is `NaN`, which let one of any size through
