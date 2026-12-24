---
'@fuzdev/fuz_app': patch
---

fix: send `Cache-Control: no-store` on `GET /api/account/status` and the db browser's three `GET` routes, refusals included, as the RPC `GET` does

- `describe_query_shape_cross_tests` now checks it on the status route, so a Rust backend needs a spine that sends it
