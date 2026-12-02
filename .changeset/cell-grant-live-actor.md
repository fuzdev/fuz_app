---
'@fuzdev/fuz_app': minor
---

fix: `cell_grant_create` refuses an actor principal that is missing or deleted with 404 `actor not found`

- fix: a grant to an actor that doesn't exist answered 500; it is now `not_found` with the message `actor not found` and no `data`, after the manage gate, so a non-manager still gets the `cell_not_found` mask
- break: a grant to a tombstoned actor, or to an actor of a deleted account, succeeded and is now refused the same way, so no grant waits to wake on an undelete. A grant to a deleted owner's actor is now this refusal rather than `cell_grant_principal_is_owner`, and a consumer's `authorize_grant_create` only sees live actors
- fix: the grant holds its grantee's account row `FOR SHARE` until it commits, so an account delete in flight is waited for and refuses the grant, and one arriving later waits for it
- feat: `query_account_lock_live_parties` and `LockedParties` (`auth/account_queries.ts`) lock the live account rows of a write's parties, named by account or by actor, in one statement in id order, then read their actors under the lock; `query_role_grant_offer_create`, `query_create_invite` and `role_grant_assign` take their account locks through it, with unchanged answers
- test: `describe_cell_relations_cross_tests` gains a case that needs the keeper's `account_delete` and an admin managing an orphaned cell; consumers running it with non-admin roots must exclude it
