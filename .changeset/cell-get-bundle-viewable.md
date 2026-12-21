---
'@fuzdev/fuz_app': minor
---

break: `cell_get`'s bundle limit counts the edges the caller may view

- `cell_get` reads its `fields` and `items` through the viewer-scoped relation reads, the far-end filter applied before `CELL_RELATIONS_BUNDLE_LIMIT`: a hidden edge no longer takes a slot, so visible edges past a run of hidden ones are bundled, and `fields_truncated` / `items_truncated` now mean more edges the caller may view (they were `true` whenever the raw relation passed the limit)

break: `query_cell_visible_ids` is deleted

- its one caller, `cell_get`'s bundle, now filters in SQL before its limit; a caller that needs the viewable subset of some ids reads them through `query_cell_list` with `ids` and its `caller`, or binds a `CellCaller` to a relation read

break: the `fuz_cell` schema, edited in place

- `cell_item.position` is `TEXT COLLATE "C"`, so the primary key orders a fractional index bytewise; the forward `cell_item_list` and `cell_get`'s bundle read it without an expression `COLLATE`
- adds `idx_cell_parent` on `cell(parent_id, created_at, id)` for live rows; drops `idx_cell_data` (the GIN on `data`, which no query used) and `idx_cell_item_parent_position` (the primary key covers it)
- the `full_cell_schema` migration's body changed in place, and migrations are tracked by name, so a database that already ran it keeps the old shape: on a non-`C` collation (`en_US.UTF-8`) it orders the forward `cell_item_list` and `cell_get`'s bundle by its own collation until migrated. Bring one to the new shape by hand, in one transaction (this entry's changes and the `cell.visibility` and `cell_field.name` ones):

  ```sql
  BEGIN;
  ALTER TABLE cell_item ALTER COLUMN position TYPE text COLLATE "C";
  ALTER TABLE cell_field ALTER COLUMN name TYPE text COLLATE "C";
  DROP INDEX IF EXISTS idx_cell_data;
  DROP INDEX IF EXISTS idx_cell_item_parent_position;
  CREATE INDEX IF NOT EXISTS idx_cell_parent ON cell (parent_id, created_at, id) WHERE deleted_at IS NULL;
  ALTER TABLE cell ALTER COLUMN visibility DROP DEFAULT;
  ALTER TABLE cell ALTER COLUMN visibility TYPE text USING visibility::text;
  ALTER TABLE cell ALTER COLUMN visibility SET DEFAULT 'private';
  ALTER TABLE cell ADD CONSTRAINT cell_visibility_check CHECK (visibility IN ('private', 'public'));
  DROP TYPE cell_visibility;
  COMMIT;
  ```

  Each `ALTER … TYPE` rewrites its table and rebuilds its primary key. The default goes first and comes back as text, since a default cast to the enum keeps the type in use

break: the schema snapshot records column collation

- `ColumnSnapshot` gains `collation_name` (`information_schema.columns.collation_name`, `null` for the database default and an uncollatable type), and `diff_schema_snapshots` compares it, so twins declaring different collations on a column fail `assert_schema_snapshots_equal`. A consumer building `ColumnSnapshot` values by hand adds the field; the Rust twin's `_testing_schema_snapshot` answers it too
