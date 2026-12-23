---
'@fuzdev/fuz_app': patch
---

fix: `FrontendWebsocketClient.request` on a connected client with the queue on rejects params that do not serialize with `internal_error` at once, where it queued them and left the promise unsettled
