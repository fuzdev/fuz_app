---
'@fuzdev/fuz_app': minor
---

fix: the role snapshot reconfirm always names its actor, and a db-admin row delete is attributed to it

- breaking: `query_role_grant_lock_active(deps, ids, self_actor_id)` (`auth/role_grant_queries.ts`) takes `self_actor_id: Uuid`, no longer `Uuid | null`: every reconfirm runs for an acting actor, as on the Rust spine
- the `db_admin_row_delete` audit row now carries the acting actor (`actor_id`) the route's role gate admitted, beside its account, as on the Rust spine; it claimed none
