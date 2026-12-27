---
'@fuzdev/fuz_app': patch
---

fix: the startup and surface warning for `max_body_size: null` reads `the server mounts no request body cap (max_body_size: null) — a middleware or each route has to cap the body`, where it said every route must cap its own
