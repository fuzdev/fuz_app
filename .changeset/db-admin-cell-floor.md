---
'@fuzdev/fuz_app': minor
---

break: `cell` and `cell_grant` join `NON_DELETABLE_TABLES`: the db-admin row `DELETE` answers them 400 `table_not_deletable` and their table detail reports `deletable: false`, since a raw row delete hard-deletes past `cell_delete`'s scope lock and writes no `cell_delete` or `cell_grant_revoke` row — delete through those actions
