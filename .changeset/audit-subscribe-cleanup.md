---
'@fuzdev/fuz_app': patch
---

fix: a cleanup from `AuditLogState.subscribe` does nothing after a later `subscribe`, where it closed the newer stream
