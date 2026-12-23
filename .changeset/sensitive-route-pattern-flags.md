---
'@fuzdev/fuz_app': patch
---

fix: `assert_sensitive_routes_rate_limited` checks every route against a pattern with the `g` flag, where it could skip one
