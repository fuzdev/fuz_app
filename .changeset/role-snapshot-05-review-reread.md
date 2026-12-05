---
'@fuzdev/fuz_app': minor
---

fix: the review verbs re-read their caller's authority under the root's scope lock and the caller's account row

- `cell_review` and `cell_proposal_review` take the governing root's scope lock shared, then the caller's account row `FOR SHARE`, and judge the caller's review authority again from the database before they take any row (`reconfirm_review_authority` in `auth/cell_steward.ts`). A teardown of the root, a delete or purge of the caller's account, or a revoke of the grant it reviewed by, in flight, is waited for and then refused as the pre-commit reconfirm refuses: 403 `role_revoked` and the `role_snapshot_refused` row, naming the request's grants missing from the caller's current ones (none for a root owner, whose authority is no grant, nor for a removed account, whose grants a delete leaves as they were). The pre-commit reconfirm misses a teardown under a root owner's review and an account delete
- a review waits behind a writer of its caller's account row (a login, a token mint, a revoke, a removal); a teardown of the root waits for the reviews in flight under it, and an admin's removal, or a revoke of an admin's grant, waits for that admin's reviews in flight
- the re-read reads the database for any request context, a test harness's preset included (the pre-commit reconfirm skips those): a preset naming grants, an account or an actor no row backs is refused
- new `role_revoked_refusal(ctx, revoked_grant_ids)` (`auth/request_context.ts`): the 403 `role_revoked` the reconfirm throws, for a handler's own re-read of its authority. The action dispatcher and the REST route runner record any such refusal a dispatch throws as the one `role_snapshot_refused` row, as they record the reconfirm's; a `transaction: false` route that catches the refusal of a transaction it opened, and answers otherwise, now records none
- breaking: `query_offer_grantor_context` is renamed `query_actor_authority_context` (its parameter `actor_id`): it reads any actor's current authority, the review verbs' caller's as well as an offer's grantor's
