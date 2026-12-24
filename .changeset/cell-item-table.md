---
'@fuzdev/fuz_app': minor
---

break: a list cell holds items: `cell_member` is `cell_item`, in the database, on the wire and in the exports

- the table is `cell_item(list_id, position, item_id, created_at)`, its reverse-lookup index `idx_cell_item_item`, its constraints PostgreSQL's default names for the new table
- the verbs: `cell_member_insert`, `cell_member_move`, `cell_member_remove` and `cell_member_list` are `cell_item_insert`, `cell_item_move`, `cell_item_remove` and `cell_item_find`
- the wire: `cell_item_insert` and `cell_item_find` take `item_id` in place of `member_id`; an item is `{list_id, position, item_id, created_at}` (`CellItemJson`); `cell_item_insert` and `cell_item_move` answer `{item}`, not `{member}`; `cell_get` answers `items` and `items_truncated`, not `members` and `members_truncated`; `cell_item_find` answers `{rows, next_cursor, cells?}`
- the refusal reasons: `cell_member_position_taken` is `cell_item_position_taken`, and `cell_member_list_requires_list_or_member` is `cell_item_find_requires_list_or_item`
- the cursors: `v1.member_pa.<position>` and `v1.member_ca.<micros>.<list_id>.<position>` are `v1.item_pa.…` and `v1.item_ca.…`; one minted before the upgrade is refused at params validation
- the audit log: the events are `cell_item_insert`, `cell_item_move` and `cell_item_remove`, the insert's and the remove's metadata names `item_id` in place of `member_id`, and `cell_clone`'s `member_count` is `item_count` and its `source_id` is `original_id`. The hand step rewrites the stored rows
- the exports: `auth/cell_member_action_specs.ts`, `auth/cell_member_actions.ts`, `auth/cell_member_audit_metadata.ts` and `db/cell_member_queries.ts` are `auth/cell_item_action_specs.ts`, `auth/cell_item_actions.ts`, `auth/cell_item_audit_metadata.ts` and `db/cell_item_queries.ts`, and every name in them follows: `CellMember*` is `CellItem*`, `CELL_MEMBER_*` is `CELL_ITEM_*`, `query_cell_member_*` is `query_cell_item_*`, and `query_cell_member_list_for_member` is `query_cell_item_list_for_item`
- an API token whose scope lists a `cell_member_*` method no longer admits that verb under its new name: mint a new token
- not every use fails a typecheck: search for `cell_member` and `member_id` in table lists, `switch` cases on audit events and texts keyed by a reason, and regenerate a committed `expected_schema.json` or surface snapshot
- the `full_cell_schema` migration's body changed in place, and migrations are tracked by name, so a database that already ran it keeps `cell_member` until migrated, and `cell_get`, `cell_clone` and the item verbs fail on it. Re-create it, or bring it to the new shape by hand with the server stopped, in one transaction. The step refuses, changing nothing, a database not in the shape it reads:

  ```sql
  BEGIN;

  -- Refuse, rolling back, unless the database is in the shape this step reads.
  DO $$
  BEGIN
    IF to_regclass('public.cell_member') IS NULL THEN
      RAISE EXCEPTION 'no cell_member table: this database is not in the shape this step reads';
    END IF;
    IF to_regclass('public.cell_item') IS NOT NULL THEN
      RAISE EXCEPTION 'cell_item already exists';
    END IF;
    IF EXISTS (SELECT 1 FROM audit_log
        WHERE event_type IN ('cell_member_insert', 'cell_member_move', 'cell_member_remove', 'cell_clone')
          AND metadata IS NOT NULL AND jsonb_typeof(metadata) <> 'object') THEN
      RAISE EXCEPTION 'an audit row to rewrite has metadata that is not an object';
    END IF;
  END
  $$;

  -- cell_member is cell_item(list_id, position, item_id, created_at)
  ALTER TABLE cell_member RENAME TO cell_item;
  ALTER TABLE cell_item RENAME COLUMN member_id TO item_id;
  ALTER TABLE cell_item RENAME CONSTRAINT cell_member_pkey TO cell_item_pkey;
  ALTER TABLE cell_item RENAME CONSTRAINT cell_member_list_id_fkey TO cell_item_list_id_fkey;
  ALTER TABLE cell_item RENAME CONSTRAINT cell_member_member_id_fkey TO cell_item_item_id_fkey;
  ALTER INDEX idx_cell_member_member RENAME TO idx_cell_item_item;
  -- PostgreSQL 18 names its NOT NULL constraints; earlier versions keep none to rename
  DO $$
  DECLARE
    pair text[];
  BEGIN
    FOREACH pair SLICE 1 IN ARRAY ARRAY[
      ['cell_member_list_id_not_null', 'cell_item_list_id_not_null'],
      ['cell_member_position_not_null', 'cell_item_position_not_null'],
      ['cell_member_member_id_not_null', 'cell_item_item_id_not_null'],
      ['cell_member_created_at_not_null', 'cell_item_created_at_not_null']
    ] LOOP
      IF EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'cell_item'::regclass AND conname = pair[1]) THEN
        EXECUTE format('ALTER TABLE cell_item RENAME CONSTRAINT %I TO %I', pair[1], pair[2]);
      END IF;
    END LOOP;
  END
  $$;

  -- stored audit rows: metadata keys first, while the old event names still select the rows
  UPDATE audit_log
  SET metadata = (metadata - 'member_id') || jsonb_build_object('item_id', metadata -> 'member_id')
  WHERE event_type IN ('cell_member_insert', 'cell_member_move', 'cell_member_remove')
    AND metadata ? 'member_id';
  UPDATE audit_log
  SET metadata = (metadata - 'member_count') || jsonb_build_object('item_count', metadata -> 'member_count')
  WHERE event_type = 'cell_clone' AND metadata ? 'member_count';
  UPDATE audit_log
  SET metadata = (metadata - 'source_id') || jsonb_build_object('original_id', metadata -> 'source_id')
  WHERE event_type = 'cell_clone' AND metadata ? 'source_id';
  UPDATE audit_log
  SET event_type = CASE event_type
      WHEN 'cell_member_insert' THEN 'cell_item_insert'
      WHEN 'cell_member_move' THEN 'cell_item_move'
      WHEN 'cell_member_remove' THEN 'cell_item_remove'
    END
  WHERE event_type IN ('cell_member_insert', 'cell_member_move', 'cell_member_remove');

  -- the tracker's checksum column, which the runner adds at boot from 0.210.0 on
  ALTER TABLE schema_version ADD COLUMN IF NOT EXISTS checksum TEXT;
  -- the cell entry's row moves from the text this step reads (or none recorded) to the
  -- text it brings the tables to, each the BLAKE3 of full_cell_schema.sql
  DO $$
  DECLARE
    updated bigint;
  BEGIN
    UPDATE schema_version
    SET checksum = 'af1349b66780f28c486d51d99eda4d49148f35e56c9a2eaef2ad456e6ae34ddc'
    WHERE namespace = 'fuz_cell' AND name = 'full_cell_schema'
      AND (checksum IS NULL OR checksum = 'fdfc6d6bac1c6f4663df495cf920397ba0de005d6e6b2244b0137a098c222e83');
    GET DIAGNOSTICS updated = ROW_COUNT;
    IF updated <> 1 THEN
      RAISE EXCEPTION 'expected one fuz_cell/full_cell_schema tracker row at the text this step reads, found %', updated;
    END IF;
  END
  $$;

  COMMIT;
  ```
