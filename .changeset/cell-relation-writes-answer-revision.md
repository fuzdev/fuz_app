---
'@fuzdev/fuz_app': minor
---

break: `cell_field_set`, `cell_field_remove`, `cell_item_insert`, `cell_item_move` and `cell_item_remove` answer the `revision` of the cell they write beside their own answer, `lock_editable_cell` takes the input's `expected_revision` as a fourth argument, and `bump_cell_revision` returns the new revision. To migrate, deploy a server that answers `revision` before a client whose specs require it, add it to a stub of these verbs, and pass `undefined` to `lock_editable_cell` for a write that checks none
