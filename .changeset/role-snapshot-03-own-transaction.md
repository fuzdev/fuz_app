---
'@fuzdev/fuz_app': minor
---

feat: a transaction a `transaction: false` route opens reconfirms its role snapshot

- `transaction_with_post_commit_rollback(route, fn)` runs `RouteContext.before_commit` — the guards' role snapshot reconfirm, set on a `transaction: false` mutation route — after `fn`, last before that transaction's commit, so its writes are held to the authority the route was admitted on; a refusal rolls it back and answers 403 `role_revoked`. A route writing on the pool with no transaction gets none
- breaking: `RouteContext` gains a required `before_commit` (a hand-built route context in a test adds `before_commit: null`); `RequestEffectsContext` gains an optional one
