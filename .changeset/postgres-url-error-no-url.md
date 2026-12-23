---
'@fuzdev/fuz_app': patch
---

fix: the `db/postgres_url.ts` helpers leave the URL, which may hold a password, out of the error they throw when it does not parse
