---
'@fuzdev/fuz_app': patch
---

fix: `cell_delete` takes the cell's scope lock, so a grant racing a cell scope's delete commits first or sees the cell gone

- `cell_delete` takes `query_scope_lock_exclusive(cell_id)` after its edit gate, before its row: a `role_grant_assign` or `role_grant_offer_create` at a cell-backed scope (`create_cell_scope_kind`) either commits before the delete or waits for it and is refused 404 `role_grant_scope_not_found`, and a `role_grant_offer_accept` there that waits for it finds its offer superseded by the teardown and is refused 400 `role_grant_offer_terminal`; one that committed first is ended by the delete, which tears the scope down
