---
'@fuzdev/fuz_app': minor
---

feat: `RoleSpec.scope_authority` — `'moderator'`, a role whose grant confers review authority over the cells under the root it is granted at

- a role with a `scope_authority` is scoped-only: `role_grant_offer_create` and `role_grant_assign` refuse a global grant or offer of it 400 `role_grant_scope_kind_not_applicable` (`grant_scope_kind_applies` answers `false` for its global scope), and the accept refuses such a pending offer as its grantor no longer authorizing it
- `create_role_registry` throws on a `scope_authority` role that lists no `applicable_scope_kinds`, lists a kind with no `ScopeKindMeta.cell_kind`, or declares the `self_service` grant path; `create_self_service_role_actions` throws on an `eligible_roles` entry with one (a self-service grant is global)
- `admin_account_list`'s `grantable_roles` leaves out a role with a `scope_authority`, since the admin UI's control offers globally
