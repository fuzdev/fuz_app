# Migrations

NOTE: AI-generated

Operator runbook for the identity-tracked migration runner in `db/migrate.ts`.
For the auth-namespace migration list see `auth/migrations.ts`. For the
subsystem map see ../src/lib/auth/CLAUDE.md.

## Schema stability

**The rule differs per namespace** — which one applies depends on whether
consumers hold long-lived data in it. A namespace is **append-only** unless
its declaration says `editable: true` (`MigrationNamespace.editable`).

**The runner checks it by checksum.** Each applied migration's row records the
BLAKE3 of the SQL text it ran (`migration_checksum`, comments and whitespace
included). A person who brings a database to an edited text by hand records
that text's checksum instead (§Accept an edited migration), so a recorded
checksum names the text the row is accepted as. At boot, before anything
pending runs, one that differs from the code's means this build carries another
text: the entry was edited since, or this build is older than the one that ran
it. Then:

- an append-only namespace refuses to boot, with `checksum-mismatch`
- an editable one logs a warning for each such entry on every boot, and goes on

A row with no checksum passes, and the runner never fills one in, since
nothing in the database says what text it ran. `baseline()` writes such rows, as
did a runner from before the column.

**`fuz_auth` is append-only: never edit a released entry.** Consumers run
deployed databases on it, and an applied entry never re-runs, so an edited
body's DDL never lands there: the boot refuses, or, on a row with no checksum,
goes on without the shape the code expects. Every change ships as a new
appended entry with idempotent DDL (`ADD COLUMN IF NOT EXISTS`, `CREATE INDEX
IF NOT EXISTS`), so a fresh bootstrap and an old deployed DB converge.
`auth/migrations.ts`'s module doc carries the incident that set the rule.
`db/schema_ready.ts` is the runtime net when that discipline lapses.

**`fuz_facts` is append-only too**: `full_fact_schema`, then `fact_holder`,
each appended the same way. `fact_holder.actor_id` references `fuz_auth`'s
`actor` table, so the namespace runs after `fuz_auth` (`create_app_backend`
already runs `fuz_auth` ahead of every `migration_namespaces` entry; a
standalone runner orders it first).

**`fuz_cell` is editable**: a single `full_cell_schema` entry, rewritten in
place when its shape changes. A database that ran an earlier body doesn't pick
up the change, and says so at each boot. The warning means the text changed,
not that the shape did: an edited comment warns too. `db/schema_ready.ts`
reports a table or column the code expects and the database lacks; it sees no
index, constraint, `CHECK`, or enum value. So a database that must keep its
data is brought to the new body by hand at each change (§Accept an edited
migration), and every other one is dropped and re-bootstrapped.

Every entry, append-only or not, is twinned by an identically named migration
on the Rust spine, which runs the same SQL text — the
`_testing_migration_tracker` parity gate compares the `(namespace, name,
sequence, checksum)` rows so a consumer can swap implementations over one
database. A consumer that runs both spines over one database does the same for
its own namespaces: each entry has one SQL text, byte for byte, on both. A
second text under one name reads as an edit.

## The SQL files

A spine migration's SQL is one file, `<name>.sql`, under
`src/lib/auth/migrations/`, `src/lib/db/cell_migrations/` or
`src/lib/db/fact_migrations/`. The Rust crate of the namespace embeds a
byte-identical copy from its own `src/migrations/`.
`src/test/db/migration_sql.gen.ts` writes each directory's texts into a module
(`auth/auth_migration_sql.ts`, `db/cell_migration_sql.ts`,
`db/fact_migration_sql.ts`), which the namespace imports, so nothing reads a
file at runtime.

To add an entry:

1. Write `<name>.sql`: idempotent, every statement ended by `;`, with only the
   comments its statements need. A frozen text's comments are frozen with it,
   so the reasons go beside its entry in the namespace's module. It holds no
   transaction control (`BEGIN`, `COMMIT`, `ROLLBACK`): a `COMMIT` or
   `ROLLBACK` would end the chain's transaction, and on the TS spine its lock
   with it.
2. Run `gro gen`, and append `{name, sql}` to the chain (`auth/migrations.ts`,
   `db/fact_migrations.ts`).
3. Add its BLAKE3 hash to `src/test/db/migration_sql_hashes.json`; the failing
   `migration_sql_hashes.test.ts` prints it.
4. Copy the `.sql` file and the hashes file to the Rust spine, and append the
   entry there.

Three tests hold the copies equal. Each repo's own unit tests hold its texts to
its copy of the hashes file, comments and line endings included, so a text
edited on one side fails there. A census fails a `.sql` file with no Rust twin
(`conformance_table_census.test.ts`), and with both checkouts present the files
themselves are compared (`conformance_table_copies.cross.test.ts`).
`.gitattributes` keeps every checkout's line endings LF.

## Runner contract

The boot algorithm, the per-namespace advisory lock, `baseline()`, and the
`MigrationError` kinds are in ./architecture.md §Migrations — there is no
programmatic bypass of `run_migrations`.

## Operator recipes

Run with the service stopped — these bypass the advisory lock.

### Rename a migration

Coordinated code+SQL change, not just SQL:

1. Stop the service. Disable auto-restart for the cutover window.
2. Run the SQL `UPDATE`. From here the old build refuses to boot
   (`name-divergence-at-N`), so it stays stopped.
3. Deploy the build with the renamed migration in the code array.
4. Start the service — boot's name-prefix verify passes.

Deploying the new name before the `UPDATE` refuses the same way until the
`UPDATE` runs.

```sql
UPDATE schema_version SET name = 'new_name'
 WHERE namespace = $ns AND name = 'old_name';
```

The row keeps its checksum, which covers the SQL text and not the name, so the
renamed entry's text must stay as it was.

### Mark a single migration applied without running it

Extreme repair — prefer `baseline()` when promoting a whole prefix:

```sql
INSERT INTO schema_version (namespace, name, sequence, applied_at)
VALUES ($ns, $name,
        (SELECT COALESCE(MAX(sequence), -1) + 1
           FROM schema_version WHERE namespace = $ns),
        NOW());
```

The row has no checksum, so the runner doesn't compare the entry's text on this
database. §Accept an edited migration records one.

### Accept an edited migration

For a database that must keep its data, on a namespace that edited an entry it
ran. If the edit was a mistake, restore the entry's text instead, and append
the change as a new entry.

1. Bring the schema to the entry's new text by hand, and compare it with a
   freshly bootstrapped database's. The checksum says the two match, and
   nothing checks that.
2. Get the checksum of the entry's text in the build that will run. The boot's
   message prints it (`code[i] has …`), and so does the database status report
   (`code has …`). A row with no checksum prints neither: compute
   `migration_checksum(sql)`, or run `b3sum` on the `.sql` file of an entry
   whose text is exactly that file. The spine's own are listed in
   `src/test/db/migration_sql_hashes.json`.
3. Record it:

```sql
ALTER TABLE schema_version ADD COLUMN IF NOT EXISTS checksum TEXT;
UPDATE schema_version SET checksum = $checksum
 WHERE namespace = $ns AND name = $name;
```

The `ALTER` is for a tracker no checksum-recording build has booted on yet, and
changes nothing on any other; the runner's next boot finds the column there.

An append-only namespace boots again, and an editable one stops warning. A
later edit to the entry is noticed as before.

### Reset a namespace

Drop the tracker rows, and each body in the namespace runs again on the next
boot, which records its checksum. Only for a namespace whose every body is
idempotent: one that isn't fails that boot or repeats its writes. A body that
finds its table there leaves it as it is, so a reset doesn't bring an older
table to the current shape. Only dropping the namespace's tables does, which
loses their rows; a database that must keep them is altered by hand.
`fuz_auth` fails its reset on a database where an actor holds one role in two
scopes.

```sql
DELETE FROM schema_version WHERE namespace = $ns;
```

Tracker surgery is direct SQL by design — `schema_version` is one of
`http/db_routes.ts`'s `NON_DELETABLE_TABLES`, so the db-admin browser refuses it.

A `set_applied()` / `rename_applied()` helper was considered and rejected —
even one sanctioned bypass that doesn't name the operator's intent invites
use as a regular tool. Direct SQL forces the operator to consciously violate
the contract.
