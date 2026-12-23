---
'@fuzdev/fuz_app': patch
---

fix: `ActionDispatcher.receive` logs an error thrown by a `send_response` handler, where it answered the request and dropped the error
