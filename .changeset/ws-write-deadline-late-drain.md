---
'@fuzdev/fuz_app': patch
---

fix: a WebSocket whose client took the bytes a write deadline covers is no longer dropped as stalled when it took them in the last milliseconds before `WS_WRITE_STALL_TIMEOUT`, or because the frame header of a later frame still in the socket's buffer was counted against it; on Node's `ws`, a client that reads nothing is no longer kept past the deadline
