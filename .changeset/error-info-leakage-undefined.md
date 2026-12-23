---
'@fuzdev/fuz_app': patch
---

fix: `assert_no_error_info_leakage` passes an `undefined` value, such as an absent `error.data`, where it threw a `TypeError`
