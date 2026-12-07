---
'@fuzdev/fuz_app': minor
---

feat: cap the admin invite list, and align a few spine edges with the Rust twin

- `invite_list` returns at most `ADMIN_INVITE_LIST_LIMIT` (200) invites, newest first; claimed invites are kept forever, so the oldest drop off the list past the cap. The admin session list's cap is now the exported `ADMIN_SESSION_LIST_LIMIT`
- breaking: `query_update_account_password(deps, id, password_hash, expected_hash)` drops its `updated_by` argument and leaves `account.updated_by` alone, as the Rust spine does — a password change is account-grain and names no editor
- the audit retention delete locks each batch `FOR UPDATE` in `created_at` order before deleting it, so two sweepers on one database wait on each other rather than deadlock
- the orphan-fact sample breaks `created_at` ties on `hash`
- `WS_CLOSE_CONNECTION_UNREGISTERED_REASON` is shared with the Rust spine, which now closes a live connection removed without a close with the same 1011
- breaking: `validate_server_env(env, home)` takes the process's `HOME` and expands a leading `~` in `FUZ_BOOTSTRAP_TOKEN_PATH`, as the Rust spine does (`~/.app/token` was read literally, a path under the working directory); `expand_tilde(path, home)` is exported from `server/env.ts`, the twin of `fuz_sys::expand_tilde`
