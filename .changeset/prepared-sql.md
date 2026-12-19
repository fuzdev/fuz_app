---
'@fuzdev/fuz_app': minor
---

feat: prepare a fixed statement once per pg connection

- `prepared_sql(text)` and `PreparedSql` in `db/db.ts`: a fixed SQL text, built once as a module constant and named by a hash of its text, that `Db.query` and `Db.query_one` take beside a plain string
- the pg adapter runs one as a named statement, so each pooled connection parses and plans it once; PGlite and pglet run its text
- `DbDeps.query_prepared`, the optional hook the pg adapter supplies; `DbCheckoutPool.query_with_checkout_timeout` takes a `PreparedSql` too
- `query_cell_for_viewer` and `query_cell_access_for_viewer`, the cell gates' one read, run prepared
- `Db.query`'s `text` parameter widens to `string | PreparedSql`, so a spy or wrapper typed `(text: string)` over it needs widening
