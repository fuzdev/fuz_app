---
'@fuzdev/fuz_app': patch
---

fix: an admin's mutation beside another admin's removal no longer deadlocks: revoking their sessions, tokens or an app role, retracting or declining an offer between them, or granting them a cell could end one of the two with a 503

- `query_count_active_accounts_with_global_role_locked` locks the active holders' account rows and no longer their actor and grant rows. A path of your own that ends an actor or a grant takes the account row first (`query_account_lock_for_revoke`)
