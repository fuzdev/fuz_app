---
'@fuzdev/fuz_app': minor
---

break: the context account is `AccountRow` (`{id, username}`, twin of the Rust `fuz_auth::AccountRow`) on `ResolvedAuth`, `RequestContext` and `RequestActorContext`, on every transport and credential leg, and in `build_request_context`, `apply_authorization_phase` and `get_public_account`; `query_account_by_id` projects `id, username` only, so no route or action handler holds the password hash — read more of the account with `query_account_summary` or the full-row reads
break: `Account` loses `password_hash`, and no account read returns it (`query_create_account`, `query_create_account_with_actor`, `query_account_by_username`, `query_account_by_email`, the admin listing)
break: `query_account_by_username_or_email` is replaced by `query_account_with_password_hash(deps, username_or_email)` → `AccountWithPasswordHash` (`{id, username, password_hash}`), the login lookup: one case-insensitive username-or-email query over live accounts, the Rust twin's
feat: `query_account_summary(deps, account_id)` → `SessionAccount` of a live account, what `GET /status` and `account_verify` now read (twin of the Rust `query_account_summary`); `GET /status` no longer answers from a preset request context without that read
break: `testing/entities.ts`'s `create_test_account` builds an `AccountRow` (`TestAccountOverrides` takes `id` and `username`), and `create_test_resolved_auth`'s `account` is an `AccountRow`
break: `seed_dev_account`, `create_test_account_with_credentials` (and so `_testing_reset`'s `extra_accounts`) and `create_test_account_with_actor` refuse a username containing `@`: these paths skip the `Username` grammar, and an `@` username could equal another account's email in the login lookup
feat: `assert_username_not_email_shaped(username)` in `primitive_schemas.ts`, the guard those paths share
