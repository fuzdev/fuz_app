---
'@fuzdev/fuz_app': minor
---

break: the `hono` peer is `>=5` and the `@hono/node-server` peer `>=2.2.0`, whose server answers a path with a percent-encoded `.` or `..` segment with a bodiless 400 before the app runs
