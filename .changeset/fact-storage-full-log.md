---
'@fuzdev/fuz_app': patch
---

fix: `PgFactStore` logs `fact storage is full` at error, with the filesystem's error, for each put that finds the disk full, when it is given a `log`; a route that answers 507 for `FactStorageFullError` needn't log it. `stream_fact_to_disk` and `write_fact_bytes_to_disk` take the `log` in a last `options` argument
