---
'@fuzdev/fuz_app': patch
---

fix: `redact_database_url` replaces an `sslpassword` query parameter with `REDACTED`, and returns `(not a URL; hidden)` for a URL with a fragment or an unencoded `@` after its host and port. An `@` in the database name or a query parameter can be written as `%40` to have the URL shown
