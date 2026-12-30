# db/

> Database layer: `Db` over PostgreSQL, PGlite and pglet, the migration runner,
> and the tables and queries of cells and facts.

An index. What a symbol does is its TSDoc, and a module's rules are its module
comment. The rest:

- ../../../docs/migrations.md — which migrations may change, how to add one, and the operator's repairs.
- ../../../docs/architecture.md §Database Initialization, §Migrations, §Data Substrate: Cells and Facts, §Query Modules.
- ../../../docs/security.md §Row Locks — the order transactions take their locks in, and where it can't hold. Read it before adding a lock or a multi-row write.
- `src/test/CLAUDE.md` §Database Tests — the fixture a query's test takes, and what only PostgreSQL can test, such as a lock.
- `src/lib/auth/CLAUDE.md` — the auth tables' own queries and migrations, and the cell verbs. `src/lib/server/` opens the database, runs the migrations, and serves facts.

Most modules have a twin in the Rust spine (crates `fuz_db`, `fuz_cell` and
`fuz_fact`) over the same tables. A change to SQL, a lock, a cursor or a hash rule
is made on both sides.

## Module map

Connecting:

- `db/db.ts` — `Db`, what every query runs on, and `prepared_sql`, for a hot fixed statement.
- `db/create_db.ts` — `create_db`, which picks the driver by the URL's scheme. The adapters are `db/db_pg.ts` (`create_pg_pool`, with its checkout and session timeouts), `db/db_pglite.ts` and `db/db_pglet.ts`.
- `db/postgres_url.ts` — a `DATABASE_URL` for `createdb` and `dropdb`, for another database on its server, or redacted for a message.
- `db/pg_error.ts` — what kind of failure a caught error is (`pg_error_code`, `is_pg_unique_violation`, `is_db_unavailable_error`). `db/db_checkout_error.ts` is a pool that gave no connection.

Migrating and checking a schema:

- `db/migrate.ts` — `run_migrations`, `baseline`, `MigrationNamespace`. `db/sql_statements.ts` splits a migration's text into statements.
- `db/status.ts` — the report of a `db:status` command (`query_db_status`, `format_db_status`).
- `db/schema_ready.ts` — `check_schema_drift`, the check of column names behind `/ready`.

Writing a query:

- `db/query_deps.ts`, `db/assert_row.ts` — a query's first argument, and the row an `INSERT … RETURNING` must give.
- `db/sql_columns.ts` — projections from a table's `*_COLUMNS` (`columns_sql`, `qualify_columns`), and `iso8601_timestamp_expr` for its timestamps.
- `db/find_page.ts` — keyset paging: the cursor, its wire schema, and the SQL of a page.
- `db/sql_identifier.ts` — `assert_valid_sql_identifier`, for a name that goes into SQL.

Cells and facts have their own sections below.

## Rules across modules

- **Only the cell modules import from `auth/`.** So `db/migrate.ts` names the reserved namespaces itself.
- **A driver package is an optional peer.** Import `pg`, PGlite and pglet as types, and load one with a dynamic `import` where it is needed.
- **SQL runs on all three engines.** `Db.query` takes one statement, since PGlite and pglet refuse more. pglet lacks some syntax, such as comparing row values, which `find_page_key_after_sql` spells out.
- **A `query_*` function opens no transaction.** Its caller does, and passes it the `Db` that the `Db.transaction` callback gets, never the outer one. A query that needs a transaction says so in its comment.
- **After a lock that may have waited, read what you decide on in a second statement.** At READ COMMITTED a subquery of the locking statement still sees the time before the wait (`query_cell_for_caller`).
- **Tell a database failure apart with the predicates of `db/pg_error.ts`, `is_db_checkout_error` or `is_transaction_commit_error`**, not by `instanceof` or a raw `code`: the driver's error can be wrapped, and an app can load two copies of fuz_app.

**Named projections.** A read or a `RETURNING` projects through the table's
`*_COLUMNS`, never a star, which `src/test/sql_star_census.test.ts` holds. A
whole cell is `cell_row_projection`. Read the module comment of
`db/sql_columns.ts` before you project a timestamp.

## Changing the schema

Whether an entry may be edited depends on its namespace
(../../../docs/migrations.md §Schema stability):

- **`fuz_cell` is one entry, edited in place.** Don't append a second.
- **`fuz_facts` and `fuz_auth` are append-only.** Never edit a released entry.

To add an entry, or edit `fuz_cell`'s, follow
../../../docs/migrations.md §The SQL files. An edit skips only the append.

- **A new column** goes in the table's `*_COLUMNS` and its row interface, in the order of the Rust const.
- **A new table** takes a `*_COLUMNS` const, or an exemption with its reason, in `src/test/db/column_projections.ts`. It goes in `CELL_DROP_TABLES` or `FACT_DROP_TABLES` too, ahead of the tables it references, and a fact table in `FACT_STORE_TABLES`.
- **The committed column maps** change with either: `src/test/CLAUDE.md` §Checks a change to `src/lib` can trip.

## Adding a paged find

1. Declare a `FindPageCursorGrammar` with a tag for each order, none used by another find, and build the input's cursor with `find_page_cursor_schema`. The spine's grammars are beside each find's schemas in `auth/`. The schema admits every tag it is given, so a find with more than one order or direction refuses the others' cursors in its handler.
2. In the query, select `page_micros` (not needed for a natural key alone), and order and filter with the `find_page_*_sql` helpers.
3. Build the answer with `to_find_page`, or `to_find_page_natural` when the grammar has a `natural_kind`. Which layer does it differs:
   - The auth finds take the page's `limit`, read one row past it and return the page from the query (`query_session_find_all_active`, `query_invite_find_all_with_usernames`).
   - The cell finds return rows, since other code reads some of them too, and take an optional limit. Their handler asks for `limit + 1` and calls `to_find_page`, or `to_find_page_natural` for a natural-key cursor. `cell_find` reads `page_next_id` instead and mints its cursor itself, since a page of whole cells can end before its limit (`data_bytes_max`).
4. Add the method to `SPINE_FIND_PAGING` (`testing/cross_backend/find_paging_census.ts`) and to the Rust table. The census fails on a `*_find` method that isn't there, and on a tag two finds share. It can't see a list under another name, such as a `_history`: add that one by hand.
5. Add its grammar and cursors to `src/test/db/find_page_cursor_vectors.json`, which the Rust crate has a copy of, and its grammar to `SPINE_GRAMMARS` in `src/test/db/find_page.test.ts`. No check notices a find missing from both.

A find that filters by access does so in SQL, before the `LIMIT`, or a page comes
back short and tells the caller that hidden rows exist.

## Cell layer

A cell is a row of JSON with an owner, a visibility, grants, and edges to other
cells. The verbs, the wire schemas and the gates are in `auth/`
(`src/lib/auth/CLAUDE.md` §Cell layer), and the consumer's guide is
../../../docs/usage.md §Cell data layer.

- `db/cell_migrations.ts` — the tables, and what each column and index is for.
- `db/cell_access_sql.ts` — who may view, edit and manage a cell, as SQL (`can_view_cell_sql`, `cell_access_sql`), and `CellCaller`, the caller the rules bind.
- `db/cell_queries.ts` — the `cell` table: the gates' read (`query_cell_for_caller`), the find (`query_cell_find`) and the bulk loads, the row locks, the writes, and `derive_cell_refs`.
- `db/cell_grant_queries.ts` — who a cell is shared with.
- `db/cell_field_queries.ts`, `db/cell_item_queries.ts` — named edges, and the ordered items of a list.
- `db/cell_audit_queries.ts` — a cell's audit timeline, found by the metadata keys that name a cell (`CELL_AUDIT_METADATA_KEYS`).

Traps:

- **Only a read that takes a caller checks access, and a relation find checks the far ends alone**, so gate the cell it lists from with `require_viewable_cell` first. To read a cell a request names, use `query_cell_for_caller`, not `query_cell_get`, and treat its level `'none'` as a miss.
- **A write query doesn't lock or gate the cell for you.** A handler starts from the gates of `auth/cell_action_helpers.ts`. Before you delete a cell that can be a role-grant scope, read `query_cell_delete`.
- **The access rule is written once, in `db/cell_access_sql.ts`.** Embed its fragments rather than testing `created_by` or `visibility` in a query. To change it, start from `src/test/CLAUDE.md` §Cell rules, then run `gro gen` and copy `src/test/db/cell_access_fragments.sql` to the Rust crate.
- **A write of `data` that came from a caller passes `auth/cell_ref_admission.ts` first**, since a cell serves the facts its `data` names.

## Fact layer

A fact is a run of bytes stored under its BLAKE3 hash. The layer is optional: an
app that doesn't store files never migrates it. The consumer's guide is
../../../docs/usage.md §Fact store, and the routes that serve facts are in
`server/serve_fact_route.ts` (../../../docs/security.md §Fact Access Control).

- `db/fact_store.ts` — `PgFactStore`, what an app reads and writes facts through. Small ones live in the row, larger ones in files.
- `db/fact_disk_storage.ts` — those files: the streaming write, the read, and `sweep_orphan_temps`.
- `db/file_fact_url.ts` — the one place the disk layout and its `file:` URL are defined. Check a row's URL with it before you open the file.
- `db/fact_store_errors.ts` — the errors an upload route answers as 413 and 507. They have no predicate, so test the class.
- `db/fact_queries.ts` — the `fact` and `fact_ref` tables, and the orphan sweep (`query_orphan_facts_delete`).
- `db/fact_holder_queries.ts` — which actor has put which fact, the possession that lets a write reference it, and the order such a write locks and reads in.
- `db/fact_migrations.ts` — the tables.

Rules:

- **An app table that references facts meets the contract of `FactReferenceColumn` and is passed to the orphan queries.** Without its foreign key a sweep can delete a fact the table uses, and a sweep that isn't told of the table fails on one.
- **Nothing here is scheduled, and no delete unlinks a file.** An app runs `query_orphan_facts_delete` and `sweep_orphan_temps` itself. It unlinks a deleted fact's file after the commit, and only when no `fact` row has the hash again and the `external_url` is that hash's own address: the comment of `query_orphan_facts_delete` has the checks.
- **A put whose row insert fails after its file is written leaves the file with no row**, and no sweep here finds it. It can't be served, and an identical put gives it a row (`PgFactStore.put`).
