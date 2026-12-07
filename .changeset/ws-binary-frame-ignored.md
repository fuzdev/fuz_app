---
'@fuzdev/fuz_app': patch
---

fix: a binary WebSocket frame is heard and ignored, unanswered, as on the Rust spine (it was stringified, answering `parse_error` on Node); the cross envelope suite pins it, and `WsTransportClient` gains `send_binary`
