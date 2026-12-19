---
'@fuzdev/fuz_app': minor
---

feat: read the caller's level on a cell without the row

- `query_cell_access_for_viewer(deps, auth, id)` in `db/cell_queries.ts`: `query_cell_for_viewer`'s statement projecting `access` alone, `null` for a missing or deleted cell; the edit gate's reads before and after `lock_editable_cell`'s lock, a link's far-end check, and `cell_grant_revoke`'s `still_admitted` use it, so none fetches `data`
- `cell_access_edits(access)` in `db/cell_access_sql.ts`: whether a `CellAccess` reaches edit (`'edit'` or `'manage'`), what the edit gates and `cell_get`'s `can_edit` ask
