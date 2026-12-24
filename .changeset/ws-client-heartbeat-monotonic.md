---
'@fuzdev/fuz_app': patch
---

fix: `FrontendWebsocketClient` measures its heartbeat on the monotonic clock, so a step of the wall clock no longer closes a live socket or holds heartbeats off
