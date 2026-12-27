---
'@fuzdev/fuz_app': patch
---

fix: `LoginForm`, `SignupForm` and `BootstrapForm` clear `AuthState.verify_error` when they mount, so a refused login's error no longer shows under the signup form; a gate that unmounts a form while `verifying` now loses the error too, so gate on `session_checked`
