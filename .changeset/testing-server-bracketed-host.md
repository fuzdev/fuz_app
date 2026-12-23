---
'@fuzdev/fuz_app': patch
---

fix: `start_testing_server` binds the host `[::1]`, which it accepted and Node then failed to resolve
