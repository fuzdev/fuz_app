---
'@fuzdev/fuz_app': minor
---

break: `cell_audit_list` is a global admin's alone

- only a caller holding the global `admin` role reads a cell's audit timeline; the cell's owner now gets the `cell_not_found` 404 a viewer, an editor and a stranger get, the same answer as a missing id. An admin gets that 404 for a missing or deleted cell. Input bounds still refuse with `invalid_params` ahead of the gate, for every caller the dispatcher admits
- `cell_audit_list`'s `cell_id` declares `id_access` `admin:field` (was `manage`), so the action manifest's column moves with it, and the spine's id seeding runner no longer seeds the method (an `admin` field is declared, not tested; the shared cell relations suite holds the 404 for the owner, an editor, a viewer and a stranger)
- `CellAccess`'s `'manage'` covers a cell's deletion, visibility and grants, no longer its audit timeline
- a UI that offered a cell's timeline to its owner gates it on the global `admin` role instead
