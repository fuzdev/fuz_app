---
'@fuzdev/fuz_app': patch
---

fix: cap `shutdown_drain_timeout_ms` at the longest timer delay, where a longer one made `AppServer.close` give up after 1 ms
