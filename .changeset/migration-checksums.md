---
'@fuzdev/fuz_app': minor
---

break: a migration edited after a database ran it refuses that database's boot

- the runner records each applied migration's `migration_checksum`, the BLAKE3 of its `sql`, in a new nullable `schema_version.checksum` column, which it adds to an existing tracker
- a recorded checksum that differs from the code's throws `MigrationError` with the kind `checksum-mismatch`, before anything pending runs; a row without one, which every migration applied before this has, passes and is never filled in
- a namespace whose entries are edited in place declares `editable: true` (`MigrationNamespace.editable`), and logs a warning for each edited entry instead; `fuz_cell` is declared so, and `fuz_auth` and `fuz_facts` are append-only
- `run_migrations` without a `log` sends that warning to `console.warn`
- a committed `/ready` fixture (`expected_schema.json`) gains the column: regenerate it
- `create_spine_migration_namespace` returns an object frozen with its list and entries, and the fields of `Migration` and `MigrationNamespace` are `readonly`, so a consumer can't change a spine namespace's mode or chain
- `docs/migrations.md` has the recipe to accept an edited entry on a database that keeps its data: bring the schema to the new text, then set the row's checksum to the code's

break: the status and tracker readers carry the checksum

- `Divergence` has a `checksum_mismatch` kind, and `MigrationStatus` has `edited`, the edited entries of an editable namespace, which `format_db_status` prints as `edited:` lines
- `MigrationTrackerEntry` has `checksum`, so `_testing_migration_tracker` returns it, and `MigrationTrackerDiff` has a `tracker_checksum_differs` kind: twin backends run one SQL text per migration, byte for byte
