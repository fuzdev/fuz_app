---
'@fuzdev/fuz_app': minor
---

feat: `role_grant_live_sql` and `role_grant_audit_metadata`, and every role-grant audit row names its scope's kind

- `role_grant_live_sql(grant, actor, account)` (`auth/role_grant_sql.ts`): an active grant held by a live actor of a live account; the spine's live-holder queries use it, as on the Rust spine
- `role_grant_audit_metadata(grant, extra)` (`auth/audit_log_schema.ts`) builds a `role_grant_create` or `role_grant_revoke` row's metadata; every spine site emits through it, as on the Rust spine
- breaking: `role_grant_create` and `role_grant_revoke` rows always carry `scope_kind` and `scope_id` (both `null` for a global grant); `role_grant_revoke`'s metadata schema declares `scope_kind`. A consumer asserting a row's exact metadata adds the field
- `query_role_grant_find_active_role_for_actor` also returns `scope_kind`, as the Rust twin does, typed `ActiveRoleGrantForActor`
