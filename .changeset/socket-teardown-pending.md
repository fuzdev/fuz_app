---
'@fuzdev/fuz_app': patch
---

fix: `FrontendWebsocketClient` rejects in-flight requests whenever it drops a socket

- `actions/socket.svelte.ts`: a `connect()` that drops a socket already closing (after the heartbeat timeout's close, or the server's, before its close event arrived) rejects the requests in flight on it with `service_unavailable`, where before they never settled; `disconnect()` now rejects them as torn down too, with the same code; the close it records is still only one this client sent
