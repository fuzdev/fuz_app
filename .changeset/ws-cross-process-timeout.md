---
'@fuzdev/fuz_app': patch
---

test: `WS_CROSS_PROCESS_TIMEOUT_MS` (`testing/transports/ws_client.ts`, 5000ms) bounds the cross-process suites' WebSocket waits: every socket they open through `create_ws_transport` or `create_admitted_ws_transport` takes it as its default in place of the in-process 1000ms one, and their bare 5000ms wait literals are it, so a wait on a spawned backend no longer fails a correct backend on a loaded machine. Waits that must outlast a server deadline keep their own longer bound
