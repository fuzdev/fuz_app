---
'@fuzdev/fuz_app': patch
---

fix: `cell_delete` takes the cell's scope lock, so a grant racing a cell scope's delete commits first or sees the cell gone

- `cell_delete` takes `query_scope_lock_exclusive(cell_id)` after its edit gate, before its row: a `role_grant_assign`, `role_grant_offer_create` or `role_grant_offer_accept` at a cell-backed scope (`create_cell_scope_exists`) either commits before the delete or waits for it and is refused 404 `role_grant_scope_not_found`. The delete still revokes nothing: grants and offers at the cell from before it stay until a teardown ends them (`query_role_grant_revoke_for_scope`)
- `role_grant_participation` adds a case: a revoke of another of a grantor's grants supersedes its pending offer at a scope ended since (`role_grant_offer_supersede`, reason `role_grant_revoked`), while one at a live scope stays; the dead-scope accept case also pins the refused offer's `role_grant_offer_list` and `role_grant_offer_history` rows. Both skip as the dead-scope accept case does — a backend that runs the suite on a builtin role and declares its skips by name adds `… > a revoke supersedes the revokee's outgoing admin offer at a scope ended since`
