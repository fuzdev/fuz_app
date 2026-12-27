---
'@fuzdev/fuz_app': patch
---

fix: the error lines of a REST request that threw name it: `Unhandled handler error: <METHOD> <path>` for a route handler and `unhandled error: <METHOD> <path>` for middleware. A test's `expect_logged_error` pattern that joins either text to the error takes the method and path between them
