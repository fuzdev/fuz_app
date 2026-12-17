---
'@fuzdev/fuz_app': minor
---

break: `db/cell_view_sql.ts` is renamed `db/cell_access_sql.ts`; its exports keep their names

- import `can_view_cell_sql`, `caller_role_grants_cte`, `cell_grant_admits_caller_sql`, `CellViewer`, `CellViewerSqlParams`, `CellViewerRoleGrant`, `cell_viewer_params`, `CELL_VIEWER_ANONYMOUS` and `CELL_VIEWER_UNRESTRICTED` from `@fuzdev/fuz_app/db/cell_access_sql.ts`

feat: the caller's level on a cell and the reviewer of a root, in SQL

- `CellAccess`, `'none' | 'view' | 'edit' | 'manage'`, and `cell_access_sql(c_alias, params)`, a text expression answering the caller's level on a cell as `can_view_cell`, `can_edit_cell` and `can_manage_cell` do, its view arm `can_view_cell_sql` itself; it needs the `caller_role_grants_cte` in scope
- `root_reviewer_sql(r_alias, params, moderator_roles)`, a text expression answering `'manager'`, `'moderator'` or NULL as `root_reviewer` does, with the moderator roles bound at the `moderator_roles` placeholder (`text[]`); `query_cell_list`'s steward arm and `query_cell_proposal_list` embed it, and `query_cell_grants_for_caller_in_cells` embeds `cell_grant_admits_caller_sql`, answering as before
