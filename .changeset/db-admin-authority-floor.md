---
'@fuzdev/fuz_app': patch
---

fix: `NON_DELETABLE_TABLES` adds `actor` and `role_grant`, so the db-admin browser refuses a row delete there with 400 `table_not_deletable`; revoke through `role_grant_revoke` and `account_delete`, which keep the keeper and last-admin guards and the revocation event
