---
'@fuzdev/fuz_app': minor
---

fix: a mutation authorized on a role grant revoked before its commit is refused and rolls back

- the action dispatcher (`perform_action` — HTTP RPC, and the WS transport too, per message) and the REST route runner reconfirm the request's role snapshot last before a mutation's transaction commits: every grant in `RequestContext.role_grants` is locked `FOR SHARE` and must still be active — or revoked in this same transaction by the acting actor itself (`revoked_by` the acting actor and `revoked_at = NOW()`, the request's own revoke) — else the transaction rolls back and the request answers 403 `role_revoked`; account-grain and grantless contexts, `GET` routes and test preset contexts read nothing
- a concurrent revoke of a grant in the snapshot can end one request with a 503 `service_unavailable` (a Postgres deadlock) instead of a 403
- new 403 reason `role_revoked` (`ERROR_ROLE_REVOKED`, `REST_ROLE_REVOKED`), derived on every non-`GET` route with an acting actor (`auth.actor !== 'none'`)
- new `query_role_grant_lock_active(deps, ids, self_actor_id)` and `confirm_role_grants_active(deps, ctx)`
- fix: a Postgres deadlock (`40P01`) now answers 503 `service_unavailable` like a failed checkout or a timed-out statement (`is_pg_deadlock`, folded into `is_db_unavailable_error`); it was a 500
- breaking: `AuthGuards` gains a required `before_commit` (`fuz_auth_guard_resolver` supplies it); a hand-written `AuthGuardResolver` returns `before_commit: null` for none
- breaking: surfaces of actor-axis mutation routes gain `403 role_revoked`, so a consumer's surface snapshot moves on its next gate run
