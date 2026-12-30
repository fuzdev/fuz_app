---
'@fuzdev/fuz_app': minor
---

feat: `PasswordChangeForm` changes the signed-in account's own password over the new `AuthState.change_password`; a change ends every session and API token, so it signs the tab out and sets `AuthState.password_changed`, on which `LoginForm` says to log in with the new password; `AuthError` gains `invalid_current_password`, and `FUZ_APP_TEXT_SET` gains the texts, which an app that translates it adds
