---
'@fuzdev/fuz_app': minor
---

break: `AuthState.verified` turns true together with `account`, where a successful `login`, `bootstrap` or `signup` set it before `account` was known; until that call's own status read applies it is false, over a tab already signed in too, and a `bootstrap` leaves `needs_bootstrap` true, so a gate keeps the form up, pending. To migrate, delete the branch for `verified` with no `account`, and read `verifying` for a sign-in that is under way
