---
'@fuzdev/fuz_app': minor
---

fix: an actor-targeted offer is declined only by its target actor, and `cell_list {ids: []}` matches nothing

- `role_grant_offer_decline` refuses a sibling actor on the recipient account with 403 `role_grant_offer_actor_mismatch`, as accept does, and leaves the offer pending; a terminal offer still answers terminal first. Matches the Rust spine.
- break: `query_role_grant_offer_decline(deps, input)` takes a `DeclineOfferInput` (`{offer_id, to_account_id, actor_id, reason}`) in place of its positional arguments, and throws `RoleGrantOfferActorMismatchError` on the sibling case
- `cell_list` with an empty `ids` list answers an empty page; it was read as no filter, every visible cell, where the Rust spine answered none
