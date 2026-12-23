---
'@fuzdev/fuz_app': patch
---

fix: the cross-backend differential compares a `__proto__` key in a response body or a database JSON value, which it dropped, and a key named like an inherited member (`constructor`) reads as missing on the side without it
