---
'@fuzdev/fuz_app': minor
---

break: a non-admin `actor_search` reaches only scopes its account holds an active grant on

- break: `actor_search` drops a non-admin's `scope_ids` on which no active actor of its account holds an active grant (any role), where it used to list any named scope's members; naming only such scopes answers `[]`. To migrate: nothing, unless a caller searches a scope it holds no grant on
- break: `actor_search`'s `scope_ids` only narrows: a non-admin omitting it searches every scope its account holds a grant on (it was refused; `ERROR_ACTOR_SEARCH_SCOPE_REQUIRED` is gone), and an empty list matches no one, for an admin too (it was everyone). To migrate: omit `scope_ids` where an admin passed `[]`
- break: `actor_search` refuses more than `ACTOR_SEARCH_SCOPE_IDS_MAX` `scope_ids` with `invalid_params`
- break: `query_actor_search` takes `reach: ActorSearchReach` in place of `scope_ids`, so an empty list no longer means everyone. To migrate: `{kind: 'all'}` for the unbounded search, `{kind: 'scopes', scope_ids}` for a trusted list, `{kind: 'held_scopes', account_id, scope_ids?}` to limit it to what the account holds
- feat: `actor_search` cross-backend suite (`describe_actor_search_cross_tests`), run by `describe_spine_cross_suites`. To migrate: a backend mounting no `actor_search` adds `actor_search: '<reason>'` to its `exclude`, and one whose `suite_roles.conferral` is a builtin role declares its skipped cases in `expected_skips`; one whose conferral role is global-only passes `overrides: {actor_search: {role, scope_kind}}` naming a scopable admin-grantable role, or `{scope_kind: null}` and declares the skips
- feat: export `DUMMY_HASH` from `auth/password_argon2.ts`
