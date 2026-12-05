---
'@fuzdev/fuz_app': minor
---

fix: the server judges role-grant expiry on the database's clock alone, as the Rust spine does

- breaking: `has_scoped_role` and `has_any_scoped_role` (`auth/request_context.ts`) lose their `now` parameter, and `cell_viewer_from_auth` (`auth/cell_authorize.ts`) its `now`. They match the request context's grants without judging `expires_at` or `revoked_at` against the app's clock: the snapshot's load (`role_grant_active_sql`, `expires_at > NOW()`) and a mutation's pre-commit reconfirm decide. The cell grant-admit and the self-service disable read the snapshot the same way
- a read no longer denies a grant that expires between the snapshot's load and its check, and an app clock running ahead of the database's no longer denies a live grant; both spines now answer alike
- a hand-built request context (a test preset) holding an expired or revoked grant now passes the checks: build the context from the grants the load returns
- `is_role_grant_active` and `has_global_role` (`auth/account_schema.ts`) are unchanged, for the client's grants (`AuthState`, admin listings)
