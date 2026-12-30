---
'@fuzdev/fuz_app': minor
---

break: a content write to a cell moves `revision`, `updated_at` and `updated_by` together: a `cell_update` with `data` or `path`, a field set or removed on the cell, an item inserted, moved or removed under it. A visibility change alone moves none of them, and a delete sets `deleted_at` alone, so `cell_find` by `updated_at` moves a list that gained an item and not a cell whose visibility changed. `query_cell_bump_revision` takes the writing actor's id as a third argument, `bump_cell_revision` takes the caller's `auth` before the cell id, `query_cell_delete` has no `deleted_by` option (the `cell_delete` audit row names who deleted), and a `query_cell_update` patch with neither `data` nor `path` no longer sets `updated_at`
