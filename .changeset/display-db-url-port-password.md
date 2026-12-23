---
'@fuzdev/fuz_app': patch
---

fix: `display_db_url` hides a URL with an unencoded `@` after its host and port, where part of a password holding an unencoded `/`, `?` or `#` was printed as the host, port or database name. A URL whose database name holds an `@` is hidden too. An `@` in a query parameter such as `user` can be written as `%40` to have the URL shown
