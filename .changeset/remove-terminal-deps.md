---
'@fuzdev/fuz_app': minor
---

break: remove the unused `TerminalDeps` and two error constants nothing returns

- breaking: `TerminalDeps` (`stdout_write`, `stdin_read`) is removed from `runtime/deps.ts` and from `RuntimeDeps`, with its Node implementation and the mock's `stdout_writes`, `stdin_buffer`, and `set_mock_stdin`. A consumer that needs terminal I/O takes it as its own deps
- breaking: `ERROR_KEEPER_ACCOUNT_NOT_FOUND` and `ERROR_INVALID_EVENT_TYPE` are removed from `http/error_schemas.ts`; no route or action answered with either
