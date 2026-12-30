---
'@fuzdev/fuz_app': minor
---

break: `query_create_account` throws `AccountTakenError` for a taken username or email, not a unique violation, so PostgreSQL doesn't log the value
