---
'@fuzdev/fuz_app': minor
---

break: require `@hono/node-server` 2.1.9 or later

- an SSE stream now closes on the request's `signal` alone, which that version aborts even when it is first read after the client has left
