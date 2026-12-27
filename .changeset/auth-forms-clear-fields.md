---
'@fuzdev/fuz_app': patch
---

fix: `SignupForm` and `BootstrapForm` clear their fields once they succeed, as `LoginForm` does, so one left mounted by a `null` `redirect_on_signup` or `redirect_on_bootstrap` no longer holds the password or the bootstrap token
