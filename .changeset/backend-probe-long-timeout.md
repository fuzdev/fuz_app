---
'@fuzdev/fuz_app': patch
---

fix: cap the `timeout_ms` of `probe_backend` at the longest timer delay, where a longer one read a live backend as down
