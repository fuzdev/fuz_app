---
'@fuzdev/fuz_app': minor
---

feat: room evictions run on a failed commit step, as revocation closes do

- `actions/room_actions.ts`: `queue_room_evict(ctx, registry, target, reason)` queues a room eviction that runs once the transaction commits and also when the commit step itself fails (`TransactionCommitError`), since that commit may have landed the removal; a handler throw drops it. The Rust spine's `fuz_actions::room::queue_room_evict` (over `PostCommitEffects::push_revocation`) is its twin
- breaking: `emit_revocation_close` is now `emit_revocation` (`http/pending_effects.ts`), for any revocation a failed commit step keeps — a close or an eviction, never an announcement
- `dispatch_with_post_commit_rollback` warns `commit failed: running the revocations anyway` where it warned `commit failed: closing the revocation's connections anyway`
