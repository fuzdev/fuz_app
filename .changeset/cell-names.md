---
'@fuzdev/fuz_app': minor
---

break: the value a cell rule binds for the caller is a `CellCaller`

- `CellViewer` is `CellCaller`, and its family follows: `CELL_CALLER_ANONYMOUS`, `CELL_CALLER_UNRESTRICTED`, `cell_caller_from_auth`, `cell_caller_params`, `CellCallerRoleGrant` and `CellCallerSqlParams` (`db/cell_access_sql.ts`); `query_cell_for_caller` and `query_cell_access_for_caller` (`db/cell_queries.ts`); `CellListParams.viewer` is `caller`, and the relation reads' and `query_cell_load_many_within`'s `viewer` parameter is `caller`
