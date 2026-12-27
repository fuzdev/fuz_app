---
'@fuzdev/fuz_app': minor
---

feat: `create_shutdown_handler` from `server/shutdown_signals.ts`, a SIGINT and SIGTERM handler that bounds the whole shutdown and picks the exit code, which `start_testing_server` uses too, so a test binary whose close hangs exits `1`
