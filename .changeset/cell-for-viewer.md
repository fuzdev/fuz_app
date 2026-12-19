---
'@fuzdev/fuz_app': minor
---

break: the cell rules run in SQL only; the in-memory predicates are removed

- `auth/cell_authorize.ts` is removed: `can_view_cell`, `can_edit_cell`, `can_manage_cell`, `root_reviewer` and `can_steward_cell` are gone; read a cell with the caller's level through `query_cell_for_viewer` instead (`access` is `'none'`, `'view'`, `'edit'` or `'manage'`)
- `cell_viewer_from_auth` moves to `db/cell_access_sql.ts`, beside `CellViewer`
- `auth/cell_relation_visibility.ts` is removed: `filter_visible_target_ids` is `query_cell_visible_ids` in `db/cell_queries.ts`, same arguments and answer
- removed from `db/cell_queries.ts`: `query_cell_view_load_many`, `CELL_VIEW_COLUMNS` and `CellViewRow`
- removed from `db/cell_grant_queries.ts`: `query_cell_grant_list_for_cells`
- `require_viewable_cell`, `require_editable_cell` and `require_manageable_cell` return `{cell, access}` rather than the row: destructure `{cell}` where the row was used
- every cell verb, the cell fact route and the relation reads answer as before

feat: the one read of a cell, on the caller's request context, in `db/cell_queries.ts`

- `query_cell_for_viewer(deps, auth, id)`: one statement reads a live cell and the caller's `CellAccess` on it, `{cell, access}`; `null` for a missing or deleted cell, `access: 'none'` for a hidden one
- it takes a `RequestContext` (or `null`) and builds the viewer from it, so it never reads as the unrestricted viewer; a gate under a row lock runs it as its own statement after the lock, since under READ COMMITTED a statement that waited on the lock keeps its first snapshot of every other table
- `cell_shared_with_caller_sql(c_alias, actor_id)` in `db/cell_access_sql.ts`: the `shared_with: 'me'` rule as a SQL predicate (another actor's cell a grant admits the caller to), the text `query_cell_list` embeds; the list answers the same rows
