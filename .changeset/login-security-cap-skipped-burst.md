---
'@fuzdev/fuz_app': patch
---

fix: `describe_login_security_cross_tests` takes a `max_sessions` its burst of correct logins can't fill when `concurrent_transactions` is `false`, where it threw for a case it skips
