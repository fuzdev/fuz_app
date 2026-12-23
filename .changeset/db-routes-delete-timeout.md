---
'@fuzdev/fuz_app': patch
---

fix: run the db routes' row `DELETE` under `DB_ADMIN_STATEMENT_TIMEOUT_MS` when its spec is remounted with `transaction: false`
