---
'@fuzdev/fuz_app': minor
---

break: `Migration` is `{name, sql}`, and `up` is gone

- a migration holds its SQL as text, one statement or several, as the Rust spine's `Migration` does; `run_migrations` splits it and runs the statements in the chain's transaction
- rewrite each `up: async (db) => {await db.query(a); await db.query(b)}` as `sql` holding `a; b`, under the same `name`: a database that recorded the migration sees nothing pending
- a step that read the database in JS becomes SQL: an `IF NOT EXISTS`, a `WHERE`, or a `DO $$ … $$` block (`ADD CONSTRAINT` with an `EXCEPTION WHEN duplicate_object` handler in place of a catalog probe)
- a text with an unterminated quote or comment, unbalanced parentheses, or a `BEGIN ATOMIC` function body fails with `migration-failed` before any of that migration runs; write such a function with a dollar-quoted body
- a text holds no transaction control (`BEGIN`, `COMMIT`, `ROLLBACK`)

break: the auth DDL constants are gone

- `auth/auth_ddl.ts` and `auth/audit_log_ddl.ts` are deleted, and `auth/role_grant_offer_sql.ts`, renamed from `auth/role_grant_offer_ddl.ts`, no longer exports `ROLE_GRANT_OFFER_SCHEMA`, `ROLE_GRANT_OFFER_PENDING_UNIQUE_INDEX` and `ROLE_GRANT_OFFER_INBOX_INDEX`; its sentinels, `ROLE_GRANT_OFFER_COLUMNS` and the select built on them stay
- to create the tables, run `AUTH_MIGRATION_NS` through `run_migrations`; to read a migration's SQL, use its `sql`

break: three modules are renamed, their exports' names unchanged

- `db/cell_ddl.ts` is `db/cell_migrations.ts` (`CELL_MIGRATION_NS`, `CELL_DROP_TABLES`)
- `db/fact_ddl.ts` is `db/fact_migrations.ts` (`FACT_MIGRATION_NS`, `FACT_DROP_TABLES`)
- `auth/role_grant_offer_ddl.ts` is `auth/role_grant_offer_sql.ts`

feat: the spine's migrations are `.sql` files the Rust spine runs byte for byte

- the schema they create is unchanged, and a migrated database sees nothing pending
- `split_sql_statements` (`db/sql_statements.ts`) divides a SQL text into its statements
