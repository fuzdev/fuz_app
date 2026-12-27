---
'@fuzdev/fuz_app': minor
---

feat: `LoginForm`, `SignupForm` and `BootstrapForm` take `null` for `redirect_on_login`, `redirect_on_signup` and `redirect_on_bootstrap`, which stays at the current URL; a gate that shows a form in place of its page passes it and keeps the page's path, query and hash
