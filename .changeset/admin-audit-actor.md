---
'@fuzdev/fuz_app': patch
---

fix: the audit rows of `admin_session_revoke_all`, `admin_token_revoke_all`, `account_lockout_clear` and `app_settings_update` name the acting admin in `actor_id`, which was null; rows already stored keep null, and an account's own `account_session_revoke_all` still names no actor
