---
'@fuzdev/fuz_app': minor
---

feat: scoped role grants and offers must name a scope kind the role applies at and a scope that exists, checked by the spine whatever `authorize` decides

- `role_grant_offer_create` and `role_grant_assign` refuse a `scope_kind` no registry declares, or one the role's `applicable_scope_kinds` doesn't list (any kind, for a role listing none), with 400 `role_grant_scope_kind_not_applicable`, before the `authorize` callback and any read
- both refuse a scope its kind's `exists` resolver denies with 404 `role_grant_scope_not_found`, after `authorize` admits the grant, under the scope lock; a caller `authorize` refuses never learns whether the scope exists
- `role_grant_offer_accept` refuses a pending offer whose scope no longer exists with 404 `role_grant_scope_not_found` (audited, left pending), and one at a kind its role no longer lists as its grantor no longer authorizing it (403 `role_grant_offer_not_authorized`); a grant revoke supersedes the revokee's outgoing offers at a dead scope, and a resolver that throws during that re-check aborts the revoke
- `create_cell_scope_kind(cell_kind, options?)` (`auth/grant_scope.ts`) is the `ScopeKindMeta` of a kind whose scopes are live cells of one `kind` (`query_cell_live_of_kind`)
- break: `ScopeKindMeta.exists` is required — `(deps, scope_id) => Promise<boolean>`, reading through the request's transaction
- break: `RoleSpec.applicable_scope_kinds` is enforced, no longer informative: a role that may be granted at a scope must list its kind, and `create_role_registry` throws when a role lists a kind and no `scope_kinds` registry is passed
- break: `RoleRegistry` carries `scope_kinds`, and `create_offer_grantor_check` takes `roles: RoleRegistry` in place of `role_specs`; `OfferGrantorCheck` gains `scope_exists`. `builtin_role_registry` is the builtins-only registry
- break: the scoped cross suites (`role_grant_participation`, `role_grant_offer_notification_ws`, `ws_role_gated`, `cell_grant_steward`, `actor_search`) and the spine's `actor_search` id seeder make a live scope per test through `create_scope` (default `create_spine_space_scope`, a `space` cell through `cell_create`); a backend scoping at another kind passes its own `create_scope`. `role_grant_participation` adds a scope-teardown case (`delete_scope`, skipped for a backend with its own `create_scope` and no `delete_scope`)
- a backend that runs `role_grant_participation` with no scope kind (a builtin conferral role, or `scope_kind: null`) and declares its skips by name adds `… > a scope's delete revokes its {role} grants and supersedes its offers (scope_destroyed)` beside the scoped-assign one
- consumers: a role granted at a scope lists its kind (`applicable_scope_kinds`), and `create_role_registry` takes a `scope_kinds` registry whose kinds carry `exists` — a classroom row read, or `create_cell_scope_kind('space')` for cell-backed spaces
