---
'@fuzdev/fuz_app': patch
---

fix: cap a server→client request's `timeout_ms` at the longest timer delay, where a longer one timed out after 1 ms
