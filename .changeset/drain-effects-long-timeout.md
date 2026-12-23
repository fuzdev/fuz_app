---
'@fuzdev/fuz_app': patch
---

fix: cap the `timeout_ms` of `drain_effects_on_shutdown` at the longest timer delay, where a longer one gave up after 1 ms
