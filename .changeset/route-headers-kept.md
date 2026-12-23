---
'@fuzdev/fuz_app': patch
---

fix: keep a login's new session cookie, and the other headers a route's answer sets, behind a middleware that reads `c.res`, such as Hono's `cors()`
