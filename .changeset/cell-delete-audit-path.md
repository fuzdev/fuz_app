---
'@fuzdev/fuz_app': patch
---

fix: a `cell_delete` that waited on a `path` change audits the cell's new `path`, not the one it had before the wait
