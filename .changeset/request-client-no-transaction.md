---
'@fuzdev/fuz_app': minor
---

break: `ctx.request_client` is `undefined` in a `side_effects: true` action

- break: a WebSocket handler that runs in a transaction no longer gets `ctx.request_client`, which could hold the transaction open while its client was silent. To migrate: ask the client from a `side_effects: false` action
