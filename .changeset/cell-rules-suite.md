---
'@fuzdev/fuz_app': minor
---

feat: `describe_spine_cross_suites` runs `cell_rules`, the verb-level cell rules over the public verbs, on every backend mounting the cell verbs

- `describe_cell_rules_cross_tests` (`testing/cross_backend/cell_rules.ts`), registered as `cell_rules` in `SUITE_NAMES`, so a consumer's one call inherits it: no listing form returns a deleted cell (`cell_list` general and by `ids`, `shared_with: 'me'`, `cell_field_list` and `cell_item_list` both ways, `cell_get`) to its owner, a grantee or an admin; `shared_with: 'me'` leaves out a cell its role holder owns and granted its own role; a cell whose owner `account_purge` removed is edited by a global admin alone, its `editor` grantee refused the 404 `cell_not_found`; listing a root's proposals needs a moderator role there (a reference-spine case)
- a grantee revokes its own grant and no other grantee's on the same cell (404 `cell_grant_not_found`), its own revoke answering `still_admitted` by view alone
- a root's owner reads another account's private contribution under its public root as the 404 `cell_not_found` until a grant admits it, the contribution unreviewed (no contribution authorizer) or admitted at once: a backend whose authorizer refuses a non-admin's `note` root or a `note` under it fails it
- a steward stays where stewards read (reference-spine cases): a moderator of a root, on a pending post under it, is answered as a nil id at every `view` field of the cell verbs, derived from `all_cell_action_specs`, but where the steward arm (`cell_get`, `cell_list`) or the review authority (`cell_review`, `cell_review_list`, the proposal verbs) reaches; a verb that starts or stops admitting a steward fails
- the far end of an edge (reference-spine cases): a stewarded post is absent from a viewable parent's `cell_get` bundle, `cell_field_list` and `cell_item_list`, `cell_item_move` answers its slot as an empty one, and a moderator's revoke of its own grant counts no stewarding as `still_admitted`
- gated on `cell_relations` (the deleted-cell case also `cell_crud`, the system-cell case also `account_lifecycle`), and the proposal, steward and far-end cases on `cell_gated_create`, which only the reference spines declare; a backend declaring those skips already covers it
- the editor-visibility case of `cell_relations` now pins the refusal's 403 and that the cell kept its visibility
- the owner-guard case seeds the `cell_grant_role` holder with `suite_roles.cell_grant`, so a consumer's role there must be one its holder may grant on a cell it owns, with no grant authorizer refusing it
- the system-cell case purges a fresh account over the keeper's daemon token: a backend whose purge refuses an account that owns cells, or that has granted, fails it
