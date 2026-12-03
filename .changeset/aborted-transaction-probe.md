---
'@fuzdev/fuz_app': patch
---

fix: the pglet and PGlite adapters refuse a transaction a swallowed statement error aborted, as the pg adapter does, instead of resolving it as committed
