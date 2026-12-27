---
'@fuzdev/fuz_app': minor
---

break: `query_audit_log_find`, `query_account_has_any` and `action_event_phase_by_kind` are gone. To migrate, read the audit log with `query_audit_log_find_with_usernames`, whose rows carry `username` and `target_username` too
