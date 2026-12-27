---
'@fuzdev/fuz_app': minor
---

feat: `is_pg_foreign_key_violation` (`db/pg_error.ts`) is true for a caught `23503` (`foreign_key_violation`) or `23001` (`restrict_violation`), either of which PostgreSQL raises for a delete that other rows reference
