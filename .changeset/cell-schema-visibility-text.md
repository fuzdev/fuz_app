---
'@fuzdev/fuz_app': minor
---

break: `cell.visibility` is text with a `CHECK`, and `cell_field.name` is collated `"C"`

- `cell.visibility` is `TEXT NOT NULL DEFAULT 'private'` with the column check `cell_visibility_check` (`'private'` or `'public'`); the `cell_visibility` enum type is gone, so SQL casting to `::cell_visibility` fails, and a visibility binds as text. `CellVisibility` and its wire values are unchanged
- `cell_field.name` is `TEXT COLLATE "C"`, so the primary key serves the forward `cell_field_list`'s bytewise order, which reads the column without an expression `COLLATE`
- both are edits to the `full_cell_schema` migration's body, which a database that already ran it doesn't run again: bring one to the new shape with the hand step in the `fuz_cell` schema entry
