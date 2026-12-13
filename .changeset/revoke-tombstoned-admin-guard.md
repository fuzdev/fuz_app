---
'@fuzdev/fuz_app': patch
---

fix: `role_grant_revoke` of a tombstoned admin's global `admin` grant reads whether the revokee is an active admin under its account row, so a revoke across the account's undelete can no longer remove the last admin; the guard's count runs first and again under the row; a revoke racing an undelete and another guard can deadlock, one side answering 503
