---
'@fuzdev/fuz_app': minor
---

feat: bound the Argon2 queue and refuse a stored hash off the production parameters

- every `argon2_password_deps` hash and verify waits behind one process-wide `WorkGate` (`argon2_permit_count`: a permit per core, fewer than libuv's thread pool; `ARGON2_QUEUE_PER_PERMIT` waiters per permit, `ARGON2_WAIT_MAX_MS`); a caller past either is answered the flat 503 `service_unavailable`, charges no rate-limit bucket, and writes no audit row
- `verify_password` answers `false` for a stored hash naming other than Argon2id v19 at the OWASP cost with a 32-byte digest (`has_production_params`), before any Argon2 work
- new `http/service_unavailable.ts`: `ServiceUnavailableError`, `is_service_unavailable_error`, `log_service_unavailable`; the route catch, `onError`, and the RPC core answer the 503 on either kind of unavailability
