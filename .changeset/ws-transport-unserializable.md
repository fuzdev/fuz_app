---
'@fuzdev/fuz_app': patch
---

fix: `FrontendWebsocketTransport.send` answers `internal_error` for a message that does not serialize, where it rejected
