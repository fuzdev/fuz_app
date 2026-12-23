---
'@fuzdev/fuz_app': minor
---

break: a set but blank `FUZ_TEST_POSTGRES_URL` is an error naming the variable, where the PostgreSQL leg was skipped or run on pglet

- `create_pg_factory` and `open_test_database` throw on a blank `postgres_url`; to migrate, unset the variable or give it a URL
- `to_test_postgres_url` (`testing/db.ts`) is the check, for a test that reads the variable itself
