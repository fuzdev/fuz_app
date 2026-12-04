---
'@fuzdev/fuz_app': minor
---

feat: `cell_delete` of a cell-backed scope tears the scope down — its grants revoked and its offers superseded, `scope_destroyed`

- deleting a cell whose kind a registered scope kind's `ScopeKindMeta.cell_kind` names revokes every active grant at the cell and supersedes every pending offer there in the delete's transaction (`query_role_grant_revoke_for_scope`, reason `scope_destroyed`, `revoked_by` the deleter), for every consumer, with no opt-out. It writes a `role_grant_revoke` row per grant (the revokee as target, metadata `{role, role_grant_id, scope_id, reason}`) and a `role_grant_offer_supersede` row per offer (`cause_id` the cell) ahead of the `cell_delete` row. No notifications and no connection closes. The delete is not recursive: a scope cell beneath the deleted one keeps its grants. A kind whose `exists` is hand-written over cells, with no `cell_kind`, gets no teardown
- break: `create_cell_actions(deps, {roles})` takes the role registry, the one `create_all_cell_actions` already takes, which now passes it to both
- `create_cell_scope_kind(cell_kind, options?)` returns the whole `ScopeKindMeta` (`{exists, cell_kind}`, plus an optional `description`); `ScopeKindMeta.cell_kind`, `cell_kind_is_scope(roles, cell_kind)` (`auth/grant_scope.ts`), `emit_scope_teardown_audits` (`auth/role_grant_offer_actions.ts`, the teardown's audit rows, for a consumer's own teardown too) and `ROLE_GRANT_SCOPE_DESTROYED_REASON` (`auth/role_schema.ts`)
- `query_role_grant_revoke_for_scope` locks the grants at its scope in id order and returns them in id order
