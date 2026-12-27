---
'@fuzdev/fuz_app': minor
---

break: `FrontendWebsocketClient.connect` clears `revoked` and reopens, where it did nothing after a `WS_CLOSE_SESSION_REVOKED` close; the client still never reopens on its own after one, and `request` still rejects while `revoked`. Guard a `connect` that counted on the no-op; code that builds a new client to get past a revocation can call `connect` instead
