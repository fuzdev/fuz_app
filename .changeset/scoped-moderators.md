---
'@fuzdev/fuz_app': minor
---

feat: scoped moderators — an active grant of a `scope_authority: 'moderator'` role scoped to a root makes its holder a reviewer of the cells under it

- `RoleRegistry.moderator_roles` lists the registry's moderator roles; `root_reviewer(auth, root, roles)` answers `'manager'` (`can_manage_cell`), `'moderator'` (a live root and an active grant of one of them scoped to its id — a global grant row counts for nothing; a root with no owner is moderatable) or `null`
- a moderator reviews (`cell_review`, `cell_proposal_review`), reads as a steward (`cell_get`, the review verbs' outputs, the cell-scoped fact route), lists both review queues (`cell_list`'s steward arm, `cell_proposal_list`) and sees `decided_by` and `cell_audit_list`'s reviewers; it gains no manage power and its own edits are still reviewed
- new 403 reason `cell_review_own_contribution` (`ERROR_CELL_REVIEW_OWN_CONTRIBUTION`): a moderator deciding a contribution, a proposal, or a proposal on a contribution its own account authored; managers are not refused
- new `query_actor_on_account(deps, actor_id, account_id)`
- breaking: `RoleRegistry` gains a required `moderator_roles`; a hand-built `RoleRegistry` literal adds it (`[]` for none)
- breaking: `create_serve_cell_fact_route_spec` must get the same registry the cell actions take, or a moderator's reads of a pending or rejected contribution's facts answer `404`
- breaking: `cell_review_authority(deps, auth, cell, roles)` takes the registry and returns `{root, reviewer}` (`RootReviewer | null`) in place of `{root, is_reviewer}`
- breaking: `can_steward_cell(auth, cell, root, roles)` and `cell_steward_admits(deps, auth, cell, roles)` take the registry
- breaking: `create_cell_proposal_actions(deps, {roles})` and `create_cell_audit_actions({roles})` take `CellActionsOptions`; `create_all_cell_actions` passes its `roles` on
- breaking: `create_serve_cell_fact_route_spec` takes `CreateServeCellFactRouteSpecOptions`, the serving options plus `roles`
- breaking: `query_cell_list`'s `CellListParams` requires `moderator_roles`, and `query_cell_proposal_list`'s `viewer` is a `CellViewer` beside a required `moderator_roles`
- testing: `spine_roles` gains `SPINE_MODERATOR_ROLE` (`moderator`, admin-grantable at `SPINE_SCOPE_KIND`, `scope_authority: 'moderator'`)
- breaking: `describe_spine_cross_suites` runs a new `cell_moderator` suite (`describe_cell_moderator_cross_tests`), gated on `capabilities.cell_gated_create` (its fact case also on `fact_serving`). To migrate: a backend without `cell_gated_create` adds the suite's `cell moderator (parity) > …` name paths to `expected_skips` beside its other `cell_gated_create` skips; the closing `check_declared_skips` names each one
