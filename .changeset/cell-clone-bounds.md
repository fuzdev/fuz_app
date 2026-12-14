---
'@fuzdev/fuz_app': minor
---

break: `cell_clone` is bounded, refusing a clone past the bound with `400 cell_clone_too_large` (`ERROR_CELL_CLONE_TOO_LARGE`); one call could write far more than its rate limit meant to allow, and cloning a clone with a patch grew a cell without limit

- breaking: a source with more than `CELL_RELATIONS_BUNDLE_LIMIT` fields, or more than that many items, is refused, shallow or deep. Only those the caller may view count
- breaking: a clone that would write more than `CELL_CLONE_DATA_BYTES_MAX` (1 MiB) of `data` is refused, counting the patched root and, in a deep clone, each item's child
- an app that words cell error reasons adds this one
- the `cell_relations` parity suite has a case for the byte bound, so a backend that runs the suite needs the bound to pass
