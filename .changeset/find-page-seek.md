---
'@fuzdev/fuz_app': patch
---

perf: a page in the middle of a long `cell_find` ordered by `created_at` starts at its cursor on PostgreSQL, where it read every row before it
