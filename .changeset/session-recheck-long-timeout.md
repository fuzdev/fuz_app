---
'@fuzdev/fuz_app': patch
---

fix: cap the `timeout_ms` of `create_session_recheck` at the longest timer delay, where a longer one could abort the recheck almost at once
