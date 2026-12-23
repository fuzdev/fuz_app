---
'@fuzdev/fuz_app': patch
---

fix: `describe_audit_completeness_tests` checks the outcome of the login events it reads, so a failed login recorded as a success fails it, and a successful one recorded as a failure
