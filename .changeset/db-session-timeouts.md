---
'@fuzdev/fuz_app': minor
---

break: bound every pooled Postgres session, and answer a timed-out statement 503

- break: `create_pg_pool` sets `statement_timeout` 30 s, `lock_timeout` 10 s and `idle_in_transaction_session_timeout` 30 s (`session_timeouts` overrides them), and throws on a URL that sets one. To migrate: remove the parameter from the URL, and don't wait inside a transaction
- break: a statement ended by a timeout, a cancel or `NOWAIT` (`57014`, `55P03`) answers 503 `service_unavailable` where it answered 500
- break: the server logs `database unavailable:` where it logged `pool checkout failed:`. To migrate: update a test that expects the old text
- feat: `is_pg_timeout` and `is_db_unavailable_error`
- fix: the migration runner is exempt from the limits, but for a 60 s lock wait
