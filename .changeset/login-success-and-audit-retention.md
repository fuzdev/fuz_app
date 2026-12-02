---
'@fuzdev/fuz_app': minor
---

break: a per-account login success budget, and audit-log retention in the auth cleanup

- feat: `default_login_success_rate_limit` (30 / 15 min) and the `login_success_rate_limiter` option on `AppServerOptions` and field on `AppServerContext`. `POST /login` reserves a slot keyed by the account's id before the password verify and records it only when a session is minted, so a wrong password never charges it; a full bucket answers 429 `rate_limit_exceeded` with `Retry-After`, a right password included. Nothing resets it, and the failure bucket still resets on success
- break: `create_account_route_specs` requires `login_success_rate_limiter` on `AccountRouteOptions`. To migrate: pass `ctx.login_success_rate_limiter` (or `null` to disable)
- break: `AppServerContext` has a required `login_success_rate_limiter`. To migrate: add it where you build one (`null` in a stub)
- break: `describe_rate_limiting_tests` adds a success-budget group, which needs the account routes to pass `ctx.login_success_rate_limiter`
- break: `AuthCleanupSchedule` is `{every_ms, audit_retention} | 'off'`, and `start_auth_cleanup` and `run_auth_cleanup(deps, {audit_retention})` take a required `audit_retention`. To migrate: pass `audit_retention: default_audit_retention` beside `every_ms`
- feat: each auth cleanup pass deletes audit rows past their outcome's retention (`AuditRetention`, `default_audit_retention`: failures 90 days, successes 365), cut off by the database clock, in batches of `AUDIT_RETENTION_BATCH_SIZE` (1000), oldest first, and at most `AUDIT_RETENTION_MAX_BATCHES_PER_PASS` (10) per outcome per pass. Each day count is an integer from 1 to `AUDIT_RETENTION_MAX_DAYS` (36500), checked on every entry path. `AuthCleanupResult` gains `expired_audit_rows`; `cleanup_expired_audit_log` runs the sweep alone
- break: the first pass after upgrading deletes failure rows older than 90 days and success rows older than 365 days. To keep that history: export it first, or pass a longer `audit_retention`
- break: `query_audit_log_cleanup_before` is deleted. To migrate: `query_audit_log_delete_expired(deps, outcome, max_age_days, limit)`, or the scheduled sweep
- feat: the `audit_log_retention_index` auth migration adds `idx_audit_log_outcome_created_at` on `audit_log (outcome, created_at)`. Its plain `CREATE INDEX` holds a SHARE lock on `audit_log` until the migration chain commits, blocking audit inserts, logins included. For a large log or a live shared database, first run `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_log_outcome_created_at ON audit_log (outcome, created_at)` out of band and check that `pg_index.indisvalid` is true for it; the migration is then a no-op
- test: `describe_login_security_cross_tests` covers the success budget: the full budget then a 429 with `Retry-After`, wrong passwords left uncharged, and a wrong password at a full bucket answering 429
