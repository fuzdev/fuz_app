# db/

> Database layer: the `Db` abstraction over pg, PGlite and pglet, the migration
> runner, and the cell content-primitive schema + queries.

For server assembly, `QueryDeps`, and migration-runner contract see the
root ../../../CLAUDE.md and ../../../docs/architecture.md /
../../../docs/migrations.md.

**CLAUDE.md is a map; TSDoc is the detail.** Per-symbol semantics live on
the code.

## Generic db infrastructure

- `db.ts` — `Db` abstraction over pg, PGlite and pglet, `query` / `query_one` /
  `transaction`, `no_nested_transaction` guard, and `TransactionCommitError`
  (realm-global brand, `is_transaction_commit_error`): every adapter throws one
  when the commit step itself fails — the `COMMIT` is refused or unanswered;
  a `COMMIT` answered `ROLLBACK` (a swallowed statement error) is a plain
  error, which pglet and PGlite, whose engines send their own `COMMIT`, find
  by a probe before it (`assert_transaction_not_aborted`) — never for a throw from the callback, where one from a transaction
  the callback ran is rewrapped plain (`to_transaction_callback_error`); `pg_error_code`
  reads through to its `cause`.
- `db_checkout_error.ts` — `DbCheckoutError` (a failed pool checkout,
  realm-global brand) + `is_db_checkout_error`; `to_thrown_jsonrpc_error` maps
  it to `service_unavailable` (503), the route catch and the server's
  `onError` to the flat `{error: 'service_unavailable'}`.
- `create_db.ts` — URL-based driver auto-detection (`postgres` /
  `pglite-file` for `file://` / `pglet-memory` for `memory://`, over
  `@fuzdev/pglet-wasm`). An in-memory PGlite is `create_pglite_db(new PGlite())`.
- `postgres_url.ts` — the libpq side of a Postgres `DATABASE_URL`, pure:
  `parse_db_name`, `to_maintenance_database_url` (database swapped for
  `postgres`, or `template1` for a target named `postgres`; password removed),
  `to_postgres_password_env` (`{PGPASSWORD}`, `{}`, or `null` on a malformed
  percent-escape), `to_createdb_args` / `to_dropdb_args` (`--no-password`,
  `--maintenance-db`, `--` before the name), `is_createdb_already_exists`,
  `with_database_name` (another database on the same server),
  `redact_database_url` (a URL fit to print), and `rewrite_query_pairs` — every
  query rewrite edits raw pairs, since `URLSearchParams` reserializes `%20` as
  `+`, which libpq reads literally. Used by `dev/setup.ts` and the test
  databases (`testing/db.ts`, `testing/cross_backend/test_database.ts`).
- `db_pg.ts` / `db_pglite.ts` / `db_pglet.ts` — driver adapters. `db_pg.ts`'s
  `create_pg_pool` builds the pool with a bounded checkout
  (`connectionTimeoutMillis`, `DEFAULT_DB_CHECKOUT_TIMEOUT_MS`) whose failure
  throws `DbCheckoutError` and whose sessions carry `DEFAULT_DB_SESSION_TIMEOUTS`
  (migrations lift them; a URL that sets one is refused), plus `query_with_checkout_timeout` behind
  `Db.with_checkout_timeout` (the audit emitter's longer wait,
  `DEFAULT_DB_AUDIT_CHECKOUT_TIMEOUT_MS`); PGlite and pglet have no pool. It also
  exports `register_pg_type_parsers`, the shared int8→number coercion (so
  `BIGSERIAL` columns read as JS numbers, matching PGlite) — called by both
  `create_db` and the test pg factory (`testing/db.ts`) so prod and tests
  read the same wire shape from one registration site. `db_pglet.ts`'s
  `PGLET_COERCION` is pglet's half of the same convention, which every pglet
  instance fuz_app creates is given.
- `migrate.ts` — advisory-lock migration runner (`run_migrations`,
  `baseline`), `Migration` / `MigrationNamespace` / `MigrationError`, and the
  reserved spine names (`reserved_migration_namespaces`): both runners refuse
  a namespace under one unless `create_spine_migration_namespace` built it —
  admission by object identity, so this module owns the names without
  importing the auth, cell, or fact chains.
- `query_deps.ts` — `QueryDeps = {db}`, the first param to every `query_*`.
- `assert_row.ts` — `assert_row(row, context)` for INSERT … RETURNING.
- `pg_error.ts` — `pg_error_code` (SQLSTATE extractor for `pg`/PGlite/pglet errors), `is_pg_unique_violation` (Postgres `23505`).
- `sql_identifier.ts` — `assert_valid_sql_identifier`.
- `list_page.ts` — the keyset page shape every growing list converts to:
  `{limit?, cursor?}` → `{items, next_cursor}` (`list_page_output`,
  `ListPageCursor`), newest first with the id breaking ties, the
  server-minted `v1.<micros>.<id>` cursor over the table's id kind
  (`ListPageIdKind`: a UUID, or a session's 64-hex digest,
  `ListPageHashCursor`), and the SQL pieces
  (`list_page_micros_sql`, `list_page_order_sql`, `list_page_after_sql` —
  the row-value comparison spelled out, which pglet lacks — and
  `to_list_page`). Twin of `fuz_db::list_page`. The list-paging census
  (`testing/cross_backend/list_paging_census.ts`) records which lists page
  how.
- `sql_columns.ts` — `columns_sql` / `qualify_columns` / `omit_columns`,
  the derivation helpers every `*_COLUMNS` projection const's variants
  (alias-qualified JOIN reads, the client-safe `minus token_hash` listing)
  are built from, so the drift guard on the base const covers them. Both
  renderers take an optional `ColumnExpr` — a per-column expression
  override, twin of the third argument to `fuz_db::qualify_columns` — and
  alias an overridden column back to its own name (TS reads rows by name;
  the Rust twin decodes positionally and needs no output name). The one
  override in this repo is `iso8601_timestamp_column(alias, column)`, twin
  of `fuz_db::iso8601_timestamp_column` down to the format literal
  (`to_char(… AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`): every
  timestamp that reaches the wire projects through it, so both spines
  serialize the same instant to the same 20-character second-precision UTC
  string. Each query module builds its override once with
  `iso8601_timestamp_expr(TABLE_COLUMNS, [...timestamp columns])` — typed
  against the const, checked at load — and passes `expr(alias)` at each
  read. `timestamp.ts` (`to_iso8601_seconds` / `ISO8601_SECONDS`) is that
  shape for stamps minted in TS rather than read from a row. A cascade's
  inner `RETURNING` inside a `WITH updated AS (…)` stays raw — the outer
  select formats, and `to_char` over already-formatted text would fail.
  `fact`'s store rows are the deliberate exception: `PgFactStore` feeds
  `FactMeta.created_at`, a `Date` in the `@fuzdev/fuz_util` `FactStore`
  contract, and nothing serializes it.
- `status.ts` — CLI DB status utility: `query_db_status` (read-only;
  per-namespace applied/pending plus name-divergence, mirroring the
  runner's boot check), `format_db_status` (the report body — the
  `database status` / `url:` header is the calling script's, using
  `display_db_url`, which renders the URL from its parse without the
  password or query). The connected body is byte-identical with the Rust
  `fuz_db` twin's; `src/test/db/status.test.ts` pins the shared fixture.
- `schema_ready.ts` — `/ready` deploy-gate core: `query_public_columns`
  (keeps `schema_version`, unlike `query_schema_snapshot`), pure
  `check_schema_drift` / `format_schema_drift` (the `/ready` 503 codes are
  `ERROR_SCHEMA_DRIFT` / `ERROR_DB_UNREACHABLE` in `http/error_schemas.ts`). Column-presence
  drift detection only (engine-portable); the HTTP route + fixture loader live
  in `http/common_routes.ts`, the gen-time regen helper in
  `testing/schema_ready_fixture.ts`.

## Cell layer

The mutable content primitive: a single `cell` table whose `data` JSONB
carries no enforced schema (a consumer may validate it by `kind` with
`validate_data`), with normalized relation + ACL sibling tables. `cell.refs` carries the fact hashes derived from `data` on every write
(`derive_cell_refs`: string values that are exactly a fact hash) — what fact
serving admits reads through, gated on write by possession
(`auth/cell_ref_admission.ts`). `path` is the **global** namespace
axis — no tenant/hub scoping; globally unique on active rows. Soft delete via
`deleted_at`; most indexes are partial on `deleted_at IS NULL`.

The wire schemas + RPC handlers + authz predicates for this layer live in
`auth/` — see `auth/CLAUDE.md` §Cell layer. The DDL/query split here is:

- **`cell_ddl.ts`** — `cell` + `cell_grant` + `cell_field` + `cell_item`
  tables; single-migration `CELL_MIGRATION_NS` (namespace `fuz_cell`).
  `cell.visibility cell_visibility NOT NULL DEFAULT 'private'` (PG ENUM
  `('private', 'public')`) — a top-level access-control column, peer to
  `cell_grant`, not a `data` field. `cell.kind text` (nullable) is the
  write-once capability/identity axis — likewise a top-level column, not a
  `data` field (`idx_cell_kind` partial-active). `cell.parent_id` / `root_id`
  (nullable self-FKs to `cell.id`) are the **directory tree** — immediate
  container + governing root (`root_id = parent.root_id ?? parent.id`, null for a
  root), immutable in v1 (`idx_cell_root` partial-active for subtree feeds).
  `cell.review_state text` (nullable — `pending` / `admitted` / `rejected`) is
  the review marker, peer to `visibility` (partial `idx_cell_review_pending` on
  `root_id WHERE review_state = 'pending'` for the review queue), set by the
  contribution authorizer's create verdict and the outcome of `cell_review`'s
  decisions, never in `data`. `cell.revision integer` is the content version:
  `+ 1` per applied content write (`data` / `path`, a field or item write on
  the cell) and once per applied proposal; visibility, review, grant, policy
  and soft-delete writes leave it.
  `cell_proposal` holds a staged edit of an admitted contribution — its ops
  (`jsonb`, each `{op, input}`), `base_revision`, an amendment `revision`, and
  `state` (`open` / `applied` / `rejected` / `withdrawn`); at most one `open`
  per cell and author (`idx_cell_proposal_open_unique`). `cell_review_decision`
  is the append-only verdict record (`admit` / `reject`, a reason,
  `decided_revision`, `proposal_id` null for the create review; `decided_by`
  a provenance stamp with no FK). Both cascade with their cell and sit on the
  db-admin delete floor.
  `cell.policy jsonb` (nullable) is a root's contribution policy, opaque to the
  spine — a table CHECK holds it to roots and to JSON objects (`policy @> '{}'`,
  the object test pglet runs too). Nullable `created_by` FK to `actor` (NULL =
  system origin); `updated_by` and `cell_grant.granted_by` are provenance stamps
  with no FK. GIN on `data` / `refs`; global partial-unique on `path`.
- **`cell_queries.ts`** —
  `query_cell_create / get / get_by_path / update / delete / set_review_state`,
  `query_cell_lock_for_write` (the content writers' first lock), `query_cell_bump_revision`,
  `_list_by_kind`, `query_cell_for_viewer` (the one read every per-cell gate
  takes, on the caller's request context: the row with the caller's
  `CellAccess` from one statement; null for a missing or deleted cell,
  `access: 'none'` for a hidden one; under a row lock it runs as its own
  statement after the lock, since a READ COMMITTED subquery keeps the
  snapshot of the statement that waited), `query_cell_for_viewer_with_review`
  (the same statement adding the caller's reviewer role when the cell is a
  root and the steward arm, given the moderator roles),
  `query_cell_visible_ids` (which of some ids the caller may view, the
  `cell_get` bundle's far-end filter),
  the generic `query_cell_list` (filter + SQL-side view predicate
  `can_view_cell_sql`, review admission included, bound
  through one `viewer: CellViewer`; the `kind` filter narrows by the `cell.kind`
  column, the `ref` filter by `cell.refs`, plus `root_id` / `review_state`
  filters for the per-root feed and review queue), `query_cell_load_many` (bulk id load of
  full rows, no visibility filter), `query_cell_load_many_within` (full rows the viewer sees,
  refused past a byte bound — the deep-clone walk; `query_cell_data_bytes` weighs a value not yet stored).
  `query_cell_list` and `query_cell_for_viewer_with_review` share one
  steward-arm text (`cell_steward_sql`).
  `query_cell_update` moves `revision` in its
  own statement when the patch writes `data` or `path`.
  `query_cell_set_review_state` is the dedicated `cell_review` write
  (`review_state` is absent from `CellUpdatePatch`, so an author can't admit
  their own via `cell_update`); admission moves only a `pending` row and
  rejection a `pending` or `admitted` one (the takedown), at the revision
  reviewed — the `WHERE` carries the from-state and the revision. `query_cell_set_policy` is the dedicated
  `cell_policy_set` write (`policy` is absent from `CellUpdatePatch`; its
  `WHERE` matches roots only). `query_cell_delete` is a one-row soft delete
  that takes no scope lock and tears no scope down — the `cell_delete` action
  adds both for a cell-backed scope (`create_cell_scope_kind`, `src/lib/auth/CLAUDE.md`).
  `cell.refs` derived from `data` via the exported
  `derive_cell_refs` on create/update (exact whole-string hashes, sorted —
  byte-identical with the Rust `extract_refs`). `CellRow.grant_count` is a
  derived projection (correlated subquery on `idx_cell_grant_cell`).
- **`cell_proposal_queries.ts`** / **`cell_review_decision_queries.ts`** —
  the proposal row (open, lock, amend, end, the visibility-masked list) and
  the decision record (create, the per-target read the outcome folds, the
  paged list). Twins of the Rust `fuz_cell` proposal and decision queries.
- **`cell_review.ts`** — the `cell.review_state` read rules as SQL texts
  (`cell_review_admits_audience_sql`: the allowlist unreviewed ‖
  `'admitted'`; `cell_review_admits_editor_sql`; `cell_review_is_stewardable_sql`),
  composed by `cell_access_sql.ts` and `query_cell_list`; the audience rule
  in memory too (`cell_review_admits_audience`, which `cell_grant_create`
  refuses a grant by); the `CELL_REVIEW_*` literals, `cell_review_is_decidable`, and
  `cell_review_outcome` (the default fold of a target's decisions: the latest
  verdict decides). Twin of the Rust `fuz_cell::cell_review`.
- **`cell_access_sql.ts`** — the cell rules in SQL: `can_view_cell_sql`
  (admin ‖ owner ‖ review-admitted public or grant), `cell_access_sql` (the
  caller's `CellAccess` on a cell — `'none'`, `'view'`, `'edit'` or
  `'manage'` — highest arm first, its view arm `can_view_cell_sql` itself),
  `root_reviewer_sql` (`'manager'`, `'moderator'` or NULL for a root, which
  the steward arm and the proposal list embed), `cell_steward_sql` (the
  steward arm: a reviewer of a pending or rejected contribution's live root,
  never part of the level), `cell_shared_with_caller_sql` (the
  `shared_with: 'me'` list's rule: another actor's cell a grant admits the
  caller to, by the review rules), the `caller_role_grants_cte` their role-shaped
  arms read, and `CellViewer` (the caller it binds, on `kind`: `anonymous`,
  an `actor` with its role grants — only an acting actor holds any — or
  `unrestricted`, which filters nothing and only the lists take;
  `cell_viewer_from_auth` builds one from a request context, an
  account-grain caller as `anonymous`, and the one read builds its own, so
  it can't read as `unrestricted`). `query_cell_list`
  embeds it beside its steward arm, and the relation lists apply it to the
  far end before `LIMIT`. Twin of the Rust `fuz_cell::cell_access_sql`,
  held to it by the rendered `src/test/db/cell_access_fragments.sql`.
- **`cell_grant_queries.ts`** — resource-side ACL: `query_cell_grant_create`
  (UPSERT on the partial unique index, actor- vs role-shaped principal),
  `_get`, `_delete` (returns deleted row), `_list_for_cell`, and
  `query_cell_grants_for_caller_in_cells` (caller-matched enrichment for
  `shared_with: 'me'`, taking the same `CellViewer` the list bound, and
  matching by `cell_grant_admits_caller_sql`).
- **`cell_field_queries.ts`** — named relations
  (`(source_id, name) → target_id`): `query_cell_field_set` (UPSERT), `_delete`,
  `_list_for_source` (`{limit, name_after}`), `_list_for_target`. Reads JOIN
  cell with `deleted_at IS NULL` so dangling relations don't surface; the list
  reads take a `CellViewer` and keep only edges whose far end it can view,
  before `LIMIT`.
- **`cell_item_queries.ts`** — ordered children
  (`(parent_id, position) → child_id`, fractional-index keyed):
  `query_cell_item_insert` (throws `23505` on collision), `_move`, `_delete`,
  `_list_for_parent` (`{limit, position_after}`), `_list_for_child`. Same
  soft-delete JOIN and viewer filter.
- **`cell_audit_queries.ts`** — `query_audit_log_list_by_cell`: matches
  `audit_log` rows whose `metadata` names the cell on any of the cell-domain
  keys (`cell_id` / `source_id` / `new_id` / `parent_id` / `child_id` /
  `target_id`), bitmap-OR over `idx_audit_log_metadata` (the `jsonb_path_ops`
  GIN the `audit_log_metadata_gin_index` auth migration ships), newest first,
  paged by `{limit, seq_before}` (exclusive on `seq`).

**Named projections** (rationale + helpers: ../../../docs/architecture.md
§Query Modules). The consts on this side: `CELL_COLUMNS`,
`CELL_GRANT_COLUMNS`, `CELL_FIELD_COLUMNS`, `CELL_ITEM_COLUMNS`, `FACT_COLUMNS`
(the meta read derives `minus bytes`), `FACT_HOLDER_COLUMNS`. The derived `grant_count` stays an
appended expression in the exported `cell_row_projection(alias)` rather than a
`CELL_COLUMNS` entry, so the const is exactly the table's column set. Column
order twins the Rust `fuz_cell` / `fuz_fact` `*_COLUMNS` consts. Every const is pinned to
the live schema — and every public table forced to carry a const or a named
exemption — by `src/test/db/column_projections.db.test.ts`; the cell
`*_queries.db.test.ts` files pin the aliased JOIN reads and `grant_count`.

## Fact layer

Content-addressed byte store. Cells reference facts by blake3 hash
(`cell.refs`, derived from `data`); the fact layer stores the bytes and
records who holds them. Optional — minimal consumers never migrate it.

- **`fact_ddl.ts`** — `fact` (content-addressed bytes: embedded `bytes` xor
  `external_url`, CHECK enforces exactly one) + `fact_ref` (declared
  dependency edges; `target_hash` deliberately not an FK, for federation) +
  `memo` (`(fn_id, input_hash) → output_hash`; the table ships, no store
  reads or writes it yet) + `fact_holder` (`(actor_id, hash)` possession
  rows, both FKs cascading). `FACT_MIGRATION_NS`, namespace
  `fuz_facts` — frozen and append-only (`full_fact_schema`, then
  `fact_holder`), each entry statement-identical with the Rust `fuz_fact`
  migration of the same name.
- **`fact_queries.ts`** — mechanical `query_put_fact` (idempotent `ON CONFLICT
DO NOTHING`), `_put_fact_refs`, `_get_fact` / `_get_fact_meta` / `_has_fact`
  / `_get_fact_refs`, `_delete_fact` (returns `{size, external_url}` for
  external unlink; it locks and checks nothing), `query_fact_lock_key_share`
  (the lock a write takes on a fact it's about to reference, before reading
  possession: cell ref admission's, and an app's typed reference's), and the
  orphan queries `query_orphan_facts_list` / `query_orphan_facts_delete` (a
  fact is orphan when no active `cell.refs` names it and no row of the
  caller's `FactReferenceColumn`s does — an app's typed references, each a
  foreign key to `fact(hash)` with an index; an invalid identifier or a fact
  store table (`FACT_STORE_TABLES`) throws before any SQL; the `older_than` cutoff keeps a fact
  whose `created_at` or any `fact_holder.created_at` is within the window, so
  a deduplicated re-upload survives any sweep whose window covers it). The
  sweep locks its candidates `FOR UPDATE SKIP LOCKED`, then the holders'
  accounts `FOR KEY SHARE`, then rechecks and deletes, so it meets a cell
  write's admission lock on the fact row (the function's TSDoc). No action
  runs it yet; visiones' Rust admin verb and cord's attachment sweep run the
  twin.
- **`fact_holder_queries.ts`** — `FACT_HOLDER_COLUMNS`, `query_put_fact_holder`
  (idempotent upsert — a repeat put refreshes the row's `created_at` to the
  most recent put), and the possession reads `query_fact_holder_table_exists` /
  `query_fact_holder_unheld` (answered from holder rows alone), which cell ref
  admission and an app's typed references share.
- **`fact_store.ts`** — `PgFactStore`, implementing `HeldFactStore` (reads per
  the `@fuzdev/fuz_util/fact_store.ts` `FactStore` contract; puts take
  `HeldFactPutOptions`, whose required `holder` — an actor id, or `null` for a
  system put, which records none — is recorded in `fact_holder` on every put
  that names one, a dedup hit included, in one transaction with the fact row and
  its refs): size-routed writes (embedded ≤ `embedded_threshold` / disk CAS
  above it), refs exactly as each put declares them (the bytes are never
  scanned), idempotent put, verify-on-read for disk-backed content. With
  `disk_root` + `fs` (the `runtime/*Deps`) configured, oversize `put` and the
  streaming `put_stream` write to the `<shard>/<rest>` disk CAS and `get` reads
  from it; without them an oversize write throws (`put_stream` needs `fs` for a
  body of any size). The disk CAS is the only place `get` reads external bytes
  from; the store makes no network request. A row whose `external_url` is not a
  `file:<shard>/<rest>` URL (the store never writes one), and any external row
  on a store with no disk CAS, reads as `null` with a warning; one naming
  another fact's file reads as `null` with an error. The serve route 404s both.
- **`file_fact_url.ts`** — the canonical `file:<shard>/<rest>` URL shape
  (`FileFactUrl` brand, `mint_file_fact_url` / `parse_file_fact_url` /
  `FILE_FACT_URL_PATTERN`) plus `fact_disk_path(hash) → {shard, rest}`, the
  single source of truth for the on-disk layout, and `file_fact_url_addresses`,
  the check that a URL names its own hash's file (twins the Rust `fuz_fact`).
- **`fact_disk_storage.ts`** — the filesystem CAS over `runtime/{FsStream,FsWrite,FsRemove,FsRead}Deps`
  (not raw `node:fs`): `stream_fact_to_disk` (bounded-memory blake3 as it
  streams, buffer→spill, fsync-then-atomic-rename — over a file already at the
  CAS path, so a repeat put heals a corrupt one), `write_fact_bytes_to_disk`
  (buffering twin), `read_fact_bytes_from_disk`, and `sweep_orphan_temps`
  (reaps stale `.tmp` spills by mtime). The temp is `fsync`ed before the
  rename publishes it (twins the Rust `fuz_fact` §fsync posture: data-sync
  before rename, parent-dir fsync waived) — the serve path streams the file
  without re-hashing, so write-time durability is the guard.
- **`fact_store_errors.ts`** — `FactPayloadTooLargeError` / `FactStorageFullError` (+
  `is_enospc_error`) thrown by `put_stream`, for a consumer route's 413 / 507.
- The HTTP serving plumbing lives under `server/` (`serve_fact_route.ts`,
  `x_accel.ts`, `fact_security_headers.ts`).

### Migration namespace order

FK dependency dictates order; consumers register via `migration_namespaces`
on `create_app_backend` (after the built-in `fuz_auth` namespace). Both
`fuz_cell` and `fuz_facts` FK into `actor`, so both follow `fuz_auth`; the
spine binary and every consumer place facts last (cross-namespace order is
otherwise immaterial to the `schema_version` rows — `sequence` is assigned
per-namespace):

```
AUTH_MIGRATION_NS (built-in, fuz_auth)
  → CELL_MIGRATION_NS (fuz_cell — FKs actor.id)
  → FACT_MIGRATION_NS (fuz_facts — fact_holder FKs actor.id)
```

### Pre-stable migration policy

Scoped to `fuz_cell`: a single `full_cell_schema` entry, so when it needs to
change shape, **rewrite the original in place** rather than appending a
follow-up. A database that already ran it doesn't pick the change up (the
runner sees the name as applied), so one that must keep its data is brought
to the new body by hand, and the rest re-bootstrap. `fuz_facts` and
`fuz_auth` are the opposite — frozen and append-only, since consumers hold
deployed databases on them. See ../../../docs/migrations.md §Schema stability.
