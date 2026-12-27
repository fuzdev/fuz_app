---
'@fuzdev/fuz_app': minor
---

break: `query_role_grant_find_active_role_for_actor` is `query_role_grant_find_unrevoked_role_for_actor`, and its result type `ActiveRoleGrantForActor` is `UnrevokedRoleGrantForActor`, since it finds expired grants too
