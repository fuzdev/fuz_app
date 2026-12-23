---
'@fuzdev/fuz_app': patch
---

fix: the teardown `create_cross_backend_global_setup` returns reports a failed backend teardown and a failed database close together, where the close's error replaced the teardown's
