---
'@fuzdev/fuz_app': minor
---

break: `cell_clone` refuses `400 cell_clone_too_large` (`ERROR_CELL_CLONE_TOO_LARGE`) for a source with more than `CELL_RELATIONS_BUNDLE_LIMIT` fields or items the caller may view, and for a clone that would write more than `CELL_CLONE_DATA_BYTES_MAX` (1 MiB) of `data`, the patched root and, in a deep clone, each item's child counted; a clone had no bound, so one call could write far more than its rate limit meant to allow, and cloning a clone with a patch grew a cell without limit. An app that words cell error reasons adds this one
