---
'@fuzdev/fuz_app': minor
---

break: `FrontendWebsocketTransport` throws for a `max_message_bytes` that is not `null` or a safe integer 0 or more, where `NaN` turned its size check off; to migrate, pass `null` where you passed `Infinity` for no check
