---
'@fuzdev/fuz_app': patch
---

fix: `AuthState.bootstrap` refused as `already_bootstrapped` or `token_file_missing` runs `check_session`, so `needs_bootstrap` follows the server: a gate that swaps its forms on it shows the login form with the refusal under it, where the bootstrap form stayed until a reload, and a browser that already holds a session is signed in
