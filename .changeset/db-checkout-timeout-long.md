---
'@fuzdev/fuz_app': patch
---

fix: cap the pool's checkout timeouts, `db_checkout_timeout_ms` and `db_audit_checkout_timeout_ms`, at the longest timer delay, where a longer one failed a checkout after 1 ms
