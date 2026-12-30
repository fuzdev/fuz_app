---
'@fuzdev/fuz_app': minor
---

feat: `cell_update`, `cell_field_set`, `cell_field_remove`, `cell_item_insert`, `cell_item_move` and `cell_item_remove` take an optional `expected_revision`, the `revision` of the cell they write as the caller last read it; when the cell is at another, the write is refused 409 `cell_revision_conflict` (`ERROR_CELL_REVISION_CONFLICT`) with `current_revision` in the error's data
