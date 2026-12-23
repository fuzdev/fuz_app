---
'@fuzdev/fuz_app': patch
---

fix: `display_db_url` reads the last of a repeated `user`, `host` or `port` query parameter, as node-postgres does, where it named the first, and keeps the leading `%` of the database name that an encoded socket host becomes when `host=` replaces it
