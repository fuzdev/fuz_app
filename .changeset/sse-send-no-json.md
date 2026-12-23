---
'@fuzdev/fuz_app': patch
---

fix: `SseStream.send` logs an error for a value with no JSON text, such as `undefined`, and sends nothing, where it sent `data: undefined`
