---
'@fuzdev/fuz_app': patch
---

fix: `Db.with_checkout_timeout` called on a `Db` it returned gives one with the new bound, where it kept the first
