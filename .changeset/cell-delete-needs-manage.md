---
'@fuzdev/fuz_app': minor
---

break: `cell_delete` needs manage, a global admin or the cell's owner, instead of edit, so an `editor` grant edits a cell but can no longer delete it

- a delete can't be undone, ends the owner's access and every grant's, skips review, and on a scope's cell tears the scope down, revoking every role grant there; none of that is an editor's to decide
- an editor's delete answers the masking 404 `cell_not_found`, as a stranger's does, and the cell stays live
- `CellDeleteInput.cell_id` declares `id_access` `manage`, so the action manifest changes; the Rust spine's `cell_delete` makes the same check and declares the same kind
- `cell_get`'s `can_edit` no longer implies a delete: a UI offering one should read `can_grant`, which is the manage tier
