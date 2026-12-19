---
'@fuzdev/fuz_app': minor
---

fix: a cell grant change takes turns with a content write on the cell's row

- `cell_grant_revoke` and `cell_grant_create` decide who may change the cell's grants on an unlocked read, so a caller without that authority takes no lock, then share-lock the cell's row before the grant row and read manage again under the lock, so a revoke or a downgrade that answered is never followed by a content write it should have refused: a write that read its level through the grant commits first, and one that locks after reads the change. Wire answers are unchanged
- `cell_delete` locks the cell's row after its scope lock and before a cell-backed scope's teardown, so it no longer deadlocks (`40P01`, a 503) with a content write by a role holder at that scope
- `query_cell_lock_for_grant` (`db/cell_queries.ts`) is the `FOR SHARE` lock and `lock_cell_for_grant_change` (`auth/cell_action_helpers.ts`) the lock and level read
