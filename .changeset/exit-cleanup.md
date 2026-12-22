---
'@fuzdev/fuz_app': minor
---

fix: stop the backend as well as its `pglet_server` when a signal ends a cross-backend run

- `register_exit_cleanup` (`testing/cross_backend/exit_cleanup.ts`) registers a cleanup of your own to run beside them
