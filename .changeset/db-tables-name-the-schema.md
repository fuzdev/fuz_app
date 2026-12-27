---
'@fuzdev/fuz_app': patch
---

fix: the database routes and `query_db_status` read, count and delete from the `public` table they list, not one of the same name in the catalog or an earlier `search_path` schema
