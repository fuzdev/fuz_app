---
'@fuzdev/fuz_app': minor
---

break: `AuthState.verify_error` is an `AuthError` (`rate_limited` with its `retry_after`, `invalid_credentials`, `no_matching_invite`, `username_or_email_taken`, a `response` with its status, its body's `error` code, and its `message`, `connection`), not a string; word it with `format_auth_error(error, labels)`, which shows a failed response as its status and code (`Error 401: invalid_token`) and never the server's prose `message`, kept on the error for a log. `format_rate_limit_message` is gone (its wording is `format_auth_error`'s), a `429` with no positive `retry_after` now reads "Try again later" rather than "in 1 minute", and a connection failure reads "Connection failed" with the cause kept on the error

add `fuz_app_labels_context`: the text `LoginForm`, `SignupForm`, `BootstrapForm`, `LogoutButton`, `ConfirmButton`, and `RoleGrantOfferInbox` show on their own, and the wording of an `AuthError`, come from `FuzAppLabels`, English by default, so an app can set its own language at its root; every label is a function, of nothing (`log_in()`) or of one object of named values (`username_rule({min, max})`, `count` for a plural), like fuz_ui's, and `relative_time` is the one formatter an app supplies beside its messages; `LoginForm`'s `username_label` now defaults to the labels' `username_or_email`
