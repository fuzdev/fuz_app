---
'@fuzdev/fuz_app': patch
---

fix: `FrontendWebsocketTransport` hands a `peer/ping` whose `id` is not a string or number, such as `null`, to `receive` instead of answering it
