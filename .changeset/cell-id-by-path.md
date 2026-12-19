---
'@fuzdev/fuz_app': minor
---

feat: resolve a cell's path to its id alone

- `query_cell_id_by_path(deps, path)` in `db/cell_queries.ts`: the id of the live cell at `path`, or `null`. `cell_get` by path resolves through it before its gated read, so it no longer loads the row twice. `query_cell_get_by_path` stays
