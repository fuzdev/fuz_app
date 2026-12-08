---
'@fuzdev/fuz_app': minor
---

add `fuz_app_labels_context`: the text `LoginForm`, `SignupForm`, `BootstrapForm`, `LogoutButton`, `ConfirmButton`, `AccountSessions`, `RoleGrantOfferInbox`, `RoleGrantOfferForm`, `RoleGrantOfferHistory`, `Datatable` (its default empty state), and the admin components (`AdminOverview`, `AdminAccounts`, `AdminSessions`, `AdminInvites`, `AdminAuditLog`, `AdminRoleGrantHistory`, `AdminSettings`, `OpenSignupToggle`, `AdminSurface`, `SurfaceExplorer`, their keys prefixed `admin_`) show on their own, and the wording of an `AuthError`, come from `FuzAppLabels`, English by default, so an app can set its own language at its root; every label is a function, of nothing (`log_in()`) or of one object of named values (`username_rule({min, max})`, `count` for a plural), like fuz_ui's, and `relative_time` is the one formatter an app supplies beside its messages; `LoginForm`'s `username_label` now defaults to the labels' `username_or_email`; `split_label` splits a label around values a component renders as markup (fuz_ui's, until fuz_app's fuz_ui has it)

break: `format_audit_metadata(event_type, metadata, labels)` takes the labels and words its summaries through new `admin_audit_*` labels; a count of one reads singular ("1 session revoked")

fix: `RoleGrantOfferHistory` with a `null` `current_actor_id` shows the direction as `-` beside the sender, as its prop doc says, rather than "received"
