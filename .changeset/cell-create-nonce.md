---
'@fuzdev/fuz_app': minor
---

feat: `cell_create` and `cell_clone` take an optional `nonce` (`CellNonce`), which makes them safe to resend: a repeat makes nothing and answers the cell the first request made, or is refused 409 `cell_nonce_spent` (`ERROR_CELL_NONCE_SPENT`) when that cell is deleted or the caller can no longer view it. `derive_cell_create_id` and `derive_cell_clone_id` (`auth/cell_derived_id.ts`) give the id a nonce makes, and `query_cell_create_with_id` inserts a cell under a given id
