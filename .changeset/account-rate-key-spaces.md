---
'@fuzdev/fuz_app': patch
---

fix: the per-account login limiter keys each use in a space of its own (`auth/account_rate_keys.ts`): a login's resolved account, a missed login's submitted identifier, and `POST /password`, so failed logins against a username no longer block its owner's password change, and a miss submitting an account's id no longer charges that account's bucket; `docs/security.md` §Account lockout names the lockout trade-off
