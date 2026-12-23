---
'@fuzdev/fuz_app': patch
---

fix: the server measures a WebSocket's receive silence on the monotonic clock, so a step of the wall clock no longer closes live sockets with `WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT` or keeps silent ones open
