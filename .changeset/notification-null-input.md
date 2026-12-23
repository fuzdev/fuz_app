---
'@fuzdev/fuz_app': patch
---

fix: refuse a `remote_notification` whose `input` is `literal(null)` at registration, since every receipt of one failed to parse; use `s.void`
