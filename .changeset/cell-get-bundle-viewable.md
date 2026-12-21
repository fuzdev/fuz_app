---
'@fuzdev/fuz_app': minor
---

break: `cell_get`'s bundle limit counts the edges the caller may view

- `cell_get` reads its `fields` and `members` through the caller-scoped relation reads, the far-end filter applied before `CELL_RELATIONS_BUNDLE_LIMIT`: a hidden edge no longer takes a slot, so visible edges past a run of hidden ones are bundled, and `fields_truncated` / `members_truncated` now mean more edges the caller may view (they were `true` whenever the raw relation passed the limit)

break: `query_cell_visible_ids` is deleted

- its one caller, `cell_get`'s bundle, now filters in SQL before its limit; a caller that needs the viewable subset of some ids reads them through `query_cell_list` with `ids` and its `caller`, or binds a `CellCaller` to a relation read

break: the `fuz_cell` schema, edited in place

- `cell_member.position` is `TEXT COLLATE "C"`, so the primary key orders a fractional index bytewise; the forward `cell_member_list` and `cell_get`'s bundle read it without an expression `COLLATE`
- adds `idx_cell_parent` on `cell(parent_id, created_at, id)` for live rows; drops `idx_cell_data` (the GIN on `data`, which no query used) and `idx_cell_item_parent_position` (the primary key covers it)
- the `full_cell_schema` migration's body changed in place, and migrations are tracked by name, so a database that already ran it keeps the old shape: on a non-`C` collation (`en_US.UTF-8`) it orders the forward member list and `cell_get`'s bundle by its own collation until migrated, and it still has `cell_item`, the `cell_visibility` enum and the old audit event names. Bring one to the new shape by hand, in one transaction: this entry's changes, the `cell.visibility` and `cell_field.name` ones, and the `cell_member` renames with the stored audit rows they name. It refuses, changing nothing, a database not in the shape it reads:

  ```sql
  BEGIN;

  -- Refuse, rolling back, unless the database is in the shape this step reads.
  DO $$
  BEGIN
    IF to_regclass('public.cell_item') IS NULL THEN
      RAISE EXCEPTION 'no cell_item table: this database is not in the shape this step reads';
    END IF;
    IF to_regclass('public.cell_member') IS NOT NULL THEN
      RAISE EXCEPTION 'cell_member already exists';
    END IF;
    IF to_regtype('public.cell_visibility') IS NULL THEN
      RAISE EXCEPTION 'no cell_visibility type: this database is not in the shape this step reads';
    END IF;
    IF EXISTS (SELECT 1 FROM audit_log
        WHERE event_type IN ('cell_item_insert', 'cell_item_move', 'cell_item_delete', 'cell_clone')
          AND metadata IS NOT NULL AND jsonb_typeof(metadata) <> 'object') THEN
      RAISE EXCEPTION 'an audit row to rewrite has metadata that is not an object';
    END IF;
  END
  $$;

  -- positions and names order bytewise; each ALTER rewrites its table and rebuilds its primary key
  ALTER TABLE cell_item ALTER COLUMN position TYPE text COLLATE "C";
  ALTER TABLE cell_field ALTER COLUMN name TYPE text COLLATE "C";
  DROP INDEX IF EXISTS idx_cell_data;
  DROP INDEX IF EXISTS idx_cell_item_parent_position;
  CREATE INDEX IF NOT EXISTS idx_cell_parent ON cell (parent_id, created_at, id) WHERE deleted_at IS NULL;

  -- cell_item is cell_member(list_id, position, member_id, created_at)
  ALTER TABLE cell_item RENAME TO cell_member;
  ALTER TABLE cell_member RENAME COLUMN parent_id TO list_id;
  ALTER TABLE cell_member RENAME COLUMN child_id TO member_id;
  ALTER TABLE cell_member RENAME CONSTRAINT cell_item_pkey TO cell_member_pkey;
  ALTER TABLE cell_member RENAME CONSTRAINT cell_item_parent_id_fkey TO cell_member_list_id_fkey;
  ALTER TABLE cell_member RENAME CONSTRAINT cell_item_child_id_fkey TO cell_member_member_id_fkey;
  ALTER INDEX idx_cell_item_child RENAME TO idx_cell_member_member;
  -- PostgreSQL 18 names its NOT NULL constraints; earlier versions keep none to rename
  DO $$
  DECLARE
    pair text[];
  BEGIN
    FOREACH pair SLICE 1 IN ARRAY ARRAY[
      ['cell_item_parent_id_not_null', 'cell_member_list_id_not_null'],
      ['cell_item_position_not_null', 'cell_member_position_not_null'],
      ['cell_item_child_id_not_null', 'cell_member_member_id_not_null'],
      ['cell_item_created_at_not_null', 'cell_member_created_at_not_null']
    ] LOOP
      IF EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'cell_member'::regclass AND conname = pair[1]) THEN
        EXECUTE format('ALTER TABLE cell_member RENAME CONSTRAINT %I TO %I', pair[1], pair[2]);
      END IF;
    END LOOP;
  END
  $$;

  -- visibility is text with a CHECK; the default depends on the enum, so it goes first
  ALTER TABLE cell ALTER COLUMN visibility DROP DEFAULT;
  ALTER TABLE cell ALTER COLUMN visibility TYPE text USING visibility::text;
  ALTER TABLE cell ALTER COLUMN visibility SET DEFAULT 'private';
  ALTER TABLE cell ADD CONSTRAINT cell_visibility_check CHECK (visibility IN ('private', 'public'));
  DROP TYPE cell_visibility;

  -- stored audit rows: metadata keys first, while the old event names still select the rows
  UPDATE audit_log
  SET metadata = (metadata - 'parent_id' - 'child_id')
    || CASE WHEN metadata ? 'parent_id'
      THEN jsonb_build_object('list_id', metadata -> 'parent_id') ELSE '{}'::jsonb END
    || CASE WHEN metadata ? 'child_id'
      THEN jsonb_build_object('member_id', metadata -> 'child_id') ELSE '{}'::jsonb END
  WHERE event_type IN ('cell_item_insert', 'cell_item_move', 'cell_item_delete')
    AND metadata IS NOT NULL;
  UPDATE audit_log
  SET metadata = (metadata - 'item_count') || jsonb_build_object('member_count', metadata -> 'item_count')
  WHERE event_type = 'cell_clone' AND metadata ? 'item_count';
  UPDATE audit_log
  SET event_type = CASE event_type
      WHEN 'cell_item_insert' THEN 'cell_member_insert'
      WHEN 'cell_item_move' THEN 'cell_member_move'
      WHEN 'cell_item_delete' THEN 'cell_member_remove'
      WHEN 'cell_field_delete' THEN 'cell_field_remove'
    END
  WHERE event_type IN ('cell_item_insert', 'cell_item_move', 'cell_item_delete', 'cell_field_delete');

  COMMIT;
  ```

  Each `ALTER … TYPE` rewrites its table and rebuilds its primary key. The visibility default goes first and comes back as text, since a default cast to the enum keeps the type in use. The audit rows keep their `seq` and contents but for the renamed event types and keys; a `cell_member_remove` row written by a staged delete, which named no member, still names none

break: the schema snapshot records column collation

- `ColumnSnapshot` gains `collation_name` (`information_schema.columns.collation_name`, `null` for the database default and an uncollatable type), and `diff_schema_snapshots` compares it, so twins declaring different collations on a column fail `assert_schema_snapshots_equal`. A consumer building `ColumnSnapshot` values by hand adds the field; the Rust twin's `_testing_schema_snapshot` answers it too
