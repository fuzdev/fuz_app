---
'@fuzdev/fuz_app': patch
---

fix: treat a `path` of `undefined` as absent when `cell_update`'s handler is called in process, where it cleared the cell's path for an admin and was refused from anyone else
