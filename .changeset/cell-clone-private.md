---
'@fuzdev/fuz_app': minor
---

break: every cell `cell_clone` writes is private, where it took its source's `visibility`. To migrate, make a clone public with `cell_update`, and each item of a deep clone too
