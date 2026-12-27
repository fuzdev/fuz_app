---
'@fuzdev/fuz_app': patch
---

fix: an `internal_error` that a handler throws as a JSON-RPC error is logged, naming the action or the route, where nothing was; a handler that logs its own line before the throw leaves two, so a test that throws one needs an `expect_logged_error` for each
