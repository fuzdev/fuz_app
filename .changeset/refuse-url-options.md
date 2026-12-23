---
'@fuzdev/fuz_app': minor
---

break: `create_pg_pool`, and so `create_db` and `create_app_backend`, refuses a database URL that sets `options`

- the pool's session timeouts overrode any that `options` set, with no word of it
- to migrate, move other settings, such as `search_path`, to the role or database; timeouts are `create_pg_pool`'s `session_timeouts`, and `create_db` and `create_app_backend` always use the defaults
