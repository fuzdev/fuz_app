---
'@fuzdev/fuz_app': minor
---

break: the cell review schema and its read rules are deleted; a cell's level is the owner, admin, public and grant arms alone

- `full_cell_schema` (namespace `fuz_cell`) is rewritten in place: the `cell.review_state` and `cell.policy` columns and their CHECKs, `idx_cell_review_pending`, and the `cell_proposal` and `cell_review_decision` tables are gone; a database that already ran it keeps them, unread (`/ready` ignores extra columns and tables), until dropped by hand: `DROP TABLE cell_review_decision, cell_proposal; DROP INDEX idx_cell_review_pending; ALTER TABLE cell DROP COLUMN review_state, DROP COLUMN policy;` (the CHECKs go with their columns)
- the read rules no longer consult a review marker: `can_view_cell_sql`, `cell_access_sql` and `cell_shared_with_caller_sql` answer by owner, global admin, `public` and grants alone, and an editor grant admits edits on any owned cell
- a cell still marked `pending` or `rejected` becomes reachable by its visibility and grants alone: a `public` one is public to anonymous callers, and a grant on it admits its holder again; before upgrading, find them with `SELECT id, visibility FROM cell WHERE review_state IN ('pending', 'rejected')` and make each private, delete it, or revoke its grants
- the steward arm is removed: `query_cell_for_viewer_with_review`, `cell_steward_sql`, `root_reviewer_sql` and `RootReviewer` are gone; a root's owner reads a contribution under it only as anyone else does
- `db/cell_review.ts` is removed (`cell_review_admits_audience_sql`, `cell_review_admits_editor_sql`, `cell_review_is_stewardable_sql`, `cell_review_admits_audience` and the `CELL_REVIEW_*` literals)
- `CellRow`, `CELL_COLUMNS`, `CellJson` and `CellCreateQueryInput` lose `review_state` and `policy`; `CellPolicy` and `CellReviewState` are removed; `cell_list` takes no `review_state` filter, and `CellListParams` loses `review_state` and `moderator_roles`
- `cell_grant_create` no longer refuses a grant on an unadmitted cell: `ERROR_CELL_GRANT_UNADMITTED` (`cell_grant_unadmitted`) is removed
- the spine keeps no scope authority: `RoleSpec.scope_authority`, `RoleRegistry.moderator_roles` and the scope-authority checks of `create_role_registry`, the offer verbs and the self-service toggle are removed; a role listing no `applicable_scope_kinds` is global-only, every other role grantable globally or at a kind it lists
- `create_serve_cell_fact_route_spec` takes `CreateServeFactRouteSpecOptions` (`CreateServeCellFactRouteSpecOptions` and its `roles` are removed), and the route's description drops the steward arm, so a consumer's surface snapshot moves
- `cell_proposal` and `cell_review_decision` leave `NON_DELETABLE_TABLES` and the cross-backend database diff; `expected_schema.json` drops them and the two columns
- testing: `SPINE_MODERATOR_ROLE` is removed, and `default_spine_surface`'s roles no longer list it
