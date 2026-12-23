---
'@fuzdev/fuz_app': patch
---

fix: `AuthState.verifying` stays true until the last overlapping check, login, bootstrap, or signup settles, where the first to settle cleared it
