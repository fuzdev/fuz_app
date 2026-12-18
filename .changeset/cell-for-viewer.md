---
'@fuzdev/fuz_app': minor
---

break: the cell rules run in SQL only; the in-memory predicates are removed

- removed from `auth/cell_authorize.ts`: `can_view_cell`, `can_edit_cell`, `can_manage_cell`, `root_reviewer` and `can_steward_cell`; read a cell with the caller's level through `query_cell_for_viewer` instead (`access` is `'none'`, `'view'`, `'edit'` or `'manage'`; `reviewer` and `steward` beside it)
- `RootReviewer` moves to `db/cell_access_sql.ts`
- removed from `auth/cell_steward.ts`: `cell_steward_admits`; the one read's `steward` answers it
- removed from `db/cell_review.ts`: `cell_review_admits_editor` and `cell_review_is_stewardable`; their SQL forms `cell_review_admits_editor_sql` and `cell_review_is_stewardable_sql` stay
- removed from `db/cell_queries.ts`: `query_cell_view_load_many`, `CELL_VIEW_COLUMNS` and `CellViewRow`
- removed from `db/cell_grant_queries.ts`: `query_cell_grant_list_for_cells`
- `require_viewable_cell`, `require_editable_cell` and `require_manageable_cell` return `{cell, access}` rather than the row: destructure `{cell}` where the row was used
- `cell_viewer_from_auth` returns `CellCallerViewer`, the viewer `query_cell_for_viewer` takes
- every cell verb, the cell fact route and the relation reads answer as before

feat: `query_cell_for_viewer(deps, viewer, id, moderator_roles)` in `db/cell_queries.ts`

- one statement reads a live cell and the caller's `CellAccess` on it, `reviewer` (the caller's role as a reviewer of the cell when it is a root) and `steward` (the steward arm: a reviewer of the cell's live root reading a pending or rejected contribution); `null` for a missing or deleted cell, `access: 'none'` for a hidden one
- `moderator_roles` null reads the level alone: the answer is `{cell, access}`, with no `reviewer` or `steward` (an overload types it)
- the viewer type refuses the `unrestricted` arm, and a call that gets past the type throws; a gate under a row lock runs it as its own statement after the lock, since under READ COMMITTED a statement that waited on the lock keeps its first snapshot of every other table
- `CellCallerViewer` in `db/cell_access_sql.ts`: every `CellViewer` but the unrestricted one, the viewer a gate reads with
