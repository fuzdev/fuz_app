---
'@fuzdev/fuz_app': minor
---

break: a purge leaves the purged actor's id on what they made. `cell.created_by`, `invite.created_by`, `invite.claimed_by` and `role_grant_offer.resulting_role_grant_id` lose their foreign keys, so an id there may name nobody; an actor given edit on a purged owner's cell keeps it, and only an admin manages the cell. A `cell_create` or `cell_clone` in flight while its caller is purged now commits, where it failed, unless the caller held a role grant or the write adds a file's ref after the purge. The orphan fact queries count a deleted cell's `refs`. The auth tables change at boot; a database that already has the `cell` table keeps its key and its old `idx_cell_refs`, and warns at boot, until `cell_created_by_fkey` is dropped and the index made again by hand
