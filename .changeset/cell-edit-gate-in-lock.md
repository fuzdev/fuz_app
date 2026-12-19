---
'@fuzdev/fuz_app': minor
---

break: `require_editable_cell` is removed; `lock_editable_cell` is every content write's edit gate

- `lock_editable_cell` (`auth/cell_action_helpers.ts`) now gates the caller on edit on an unlocked read of the level alone, so a refused caller takes no lock, then locks the cell's row and reads the level again under it; its signature and return are unchanged. A consumer that called `require_editable_cell` before `lock_editable_cell` drops the first call; one that called it alone, for a gate without a write, reads `query_cell_for_viewer` and asks `cell_access_edits` of its `access`
- `cell_update` checks visibility, a `kind` inside `data`, and the per-kind `validate_data` after the lock, against the locked row and the level read under it. Wire answers and the order in which refusals win are unchanged for a caller whose level and row hold while it waits; one whose level or row changed during the wait is answered by the level and row under the lock

fix: a link write checks its far end under the lock

- `cell_field_set` (its `target_id`) and `cell_item_insert` (its `child_id`) read the caller's view of the far end after locking the source or parent, so a far end revoked, made private or deleted while the write waited refuses it with the same `cell_not_found` 404. The far end isn't locked: a change to it that commits between that read and the write's commit still lands after a link that answered
- `require_link_end_viewable` (`auth/cell_action_helpers.ts`) is that check
