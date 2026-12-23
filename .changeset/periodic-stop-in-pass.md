---
'@fuzdev/fuz_app': patch
---

fix: make `PeriodicTask.stop` wait for the pass in progress when that pass calls it before its first `await`
