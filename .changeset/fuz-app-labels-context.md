---
'@fuzdev/fuz_app': minor
---

break: `AuthState.verify_error` is an `AuthError` (a `RequestError` from `ui/request_error.ts`, or `invalid_credentials`, `invalid_bootstrap_token`, `already_bootstrapped`, `token_file_missing`, `token_file_undeletable`, `no_matching_invite`, `username_or_email_taken`), not a string; each refusal is matched on its status and code together, so a bare `401` or `403` (a proxy's, the origin check's) is no longer read as wrong credentials or a missing invite; word it with `format_auth_error(error, labels)`, which never shows the server's prose `message`, kept on the error for a log. `format_rate_limit_message` is gone (its wording is `format_auth_error`'s), a `429` with no positive `retry_after` now reads "Try again later" rather than "in 1 minute", and a connection failure reads "Connection failed" with the cause kept on the error

add `fuz_app_labels_context`: the text `LoginForm`, `SignupForm`, `BootstrapForm`, `LogoutButton`, `ConfirmButton`, `AccountSessions`, `RoleGrantOfferInbox`, `RoleGrantOfferForm`, `RoleGrantOfferHistory`, `Datatable` (its default empty state), and the admin components (`AdminOverview`, `AdminAccounts`, `AdminSessions`, `AdminInvites`, `AdminAuditLog`, `AdminRoleGrantHistory`, `AdminSettings`, `OpenSignupToggle`, `AdminSurface`, `SurfaceExplorer`, their keys prefixed `admin_`) show on their own, and the wording of an `AuthError`, come from `FuzAppLabels`, English by default, so an app can set its own language at its root; every label is a function, of nothing (`log_in()`) or of one object of named values (`username_rule({min, max})`, `count` for a plural), like fuz_ui's, and `relative_time` is the one formatter an app supplies beside its messages; `LoginForm`'s `username_label` now defaults to the labels' `username_or_email`

break: `format_audit_metadata(event_type, metadata, labels)` takes the labels and words its summaries through new `admin_audit_*` labels; a count of one reads singular ("1 session revoked")

fix: `RoleGrantOfferHistory` with a `null` `current_actor_id` shows the direction as `-` beside the sender, as its prop doc says, rather than "received"
