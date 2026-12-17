---
'@fuzdev/fuz_app': minor
---

break: role grants need an acting actor — `RequestContext` and `CellViewer` are unions whose types admit no actor-less caller holding roles

- `RequestContext` is now `RequestAccountContext | RequestActorContext`, told apart by `actor`: the account-only arm is `{account, actor: null, role_grants: readonly []}`, the actor arm `{account, actor, role_grants}`, and every field of both is `readonly`. `RequestActorContext` no longer extends an interface; it is the actor arm itself. A hand-built context that sets `actor: null` must set `role_grants: []`, and one typed `actor: Actor | null` with grants no longer type-checks — build the arm it means. Code that assigned `ctx.role_grants = …` builds a new context instead (`{...ctx, role_grants}`). A test that cast a partial object `as RequestActorContext` is unaffected
- `refresh_role_grants` takes and returns `RequestActorContext`; it threw on an account-grain context and now refuses one at compile time. Narrow on `ctx.actor !== null` first
- `recheck_admission`'s `RecheckAdmissionInput.request_context` is a `RequestActorContext`, as on the Rust spine: every long-lived connection's gate requires an acting actor, so the actor re-read is no longer conditional. A direct caller holding a `RequestContext` narrows it where its gate's `actor: 'required'` is known; `register_action_ws` does so at the upgrade, refusing an account-only context as it refuses a credential naming another account
- `CellViewer` (`db/cell_access_sql.ts`) is three arms on `kind`: `{kind: 'anonymous'}`, `{kind: 'actor', actor_id, is_admin, role_grants}` with `role_grants` a list of `{role, scope_id}` pairs (`CellViewerRoleGrant`), and `{kind: 'unrestricted'}`. The parallel `role_grant_roles` / `role_grant_scope_ids` arrays are gone from the shape — `cell_viewer_params` unzips the pairs for SQL, binding the same four values as before, and no longer throws, since nothing can be unparallel. `CELL_VIEWER_ANONYMOUS` and `CELL_VIEWER_UNRESTRICTED` are the `anonymous` and `unrestricted` arms; the unrestricted read no longer poses as a global admin
- `cell_viewer_from_auth` maps `null` and an account-grain context to `anonymous` and an actor context to `actor`, answering as before
- a consumer building a `CellViewer` by hand writes the arm: `{actor_id: null, ...}` becomes `CELL_VIEWER_ANONYMOUS`, an actor's viewer `{kind: 'actor', actor_id, is_admin, role_grants: [{role, scope_id}]}`
- `docs/security.md` § Authorization states the rule: role grants, and with them every role and moderator arm, need an acting actor
