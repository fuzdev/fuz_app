---
'@fuzdev/fuz_app': minor
---

fix: every `cell_update` patch reads the caller's level under the row lock

- a patch with no `data` or `path` now locks the cell and reads the level again, as a content write did, so an editor whose grant was revoked while the patch waited on the lock is refused (the `cell_not_found` 404) rather than written and answered the cell; the visibility check reads that level too
- `lock_editable_cell` (`auth/cell_action_helpers.ts`) is that lock and read
