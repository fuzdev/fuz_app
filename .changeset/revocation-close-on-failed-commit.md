---
'@fuzdev/fuz_app': minor
---

feat: a revocation's connection closes run when its commit step fails, since a commit with no answer may have landed

- feat: `TransactionCommitError` (`db/db.ts`, the driver's error as `cause`) and `is_transaction_commit_error`, recognized across copies of fuz_app. The pg, PGlite and pglet adapters throw it when the commit step fails: the `COMMIT` rejects, refused or unanswered. A `COMMIT` PostgreSQL answers with `ROLLBACK` (a swallowed statement error) still throws a plain error. A throw from the transaction callback is never wrapped; one a transaction inside the callback threw is rewrapped as a plain error (`to_transaction_callback_error`), so it can't pass for the outer commit's
- feat: `dispatch_with_post_commit_rollback` keeps the closes queued through `queue_connection_close` when the dispatch throws a `TransactionCommitError`, and discards every other effect; a handler throw still discards all of them. It takes optional `options: DispatchWithPostCommitRollbackOptions` (`{log, label}`) and warns `commit failed: closing the revocation's connections anyway` there. `emit_revocation_close` queues such a close; a close queued through a raw `emit_after_commit` thunk is discarded with the rest
- feat: `POST /logout`, `POST /password`, and a `POST /login` whose session cap evicts close their session's, account's, or evicted sessions' connections on a failed commit step, then answer the same 500
- break: an error from the commit step reaches a caller wrapped in a `TransactionCommitError`. `pg_error_code`, and so `is_pg_timeout` and `is_pg_unique_violation`, read through to its `cause`; code that reads `.code` off a caught commit error directly reads `err.cause` instead. The thrown error's name and message changed too (`TransactionCommitError: transaction commit failed: …`), for code matching error text
