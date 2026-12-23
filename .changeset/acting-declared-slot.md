---
'@fuzdev/fuz_app': patch
---

fix: read a route's `acting` only from the `query` or `input` that declares it, not from an undeclared key in the other
