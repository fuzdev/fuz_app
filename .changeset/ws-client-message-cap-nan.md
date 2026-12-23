---
'@fuzdev/fuz_app': patch
---

fix: `FrontendWebsocketTransport` refuses a `max_message_bytes` that is not `null` or a safe integer 0 or more, where `NaN` turned its size check off
