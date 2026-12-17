---
'@fuzdev/fuz_app': minor
---

feat: `describe_spine_cross_suites` runs `cell_rules`, the verb-level cell rules over the public verbs, on every backend mounting the cell verbs

- `describe_cell_rules_cross_tests` (`testing/cross_backend/cell_rules.ts`), registered as `cell_rules` in `SUITE_NAMES`, so a consumer's one call inherits it: no listing form returns a deleted cell (`cell_list` general and by `ids`, `shared_with: 'me'`, `cell_field_list` and `cell_item_list` both ways, `cell_get`) to its owner, a grantee or an admin; `shared_with: 'me'` leaves out a cell its role holder owns and granted its own role; a cell whose owner `account_purge` removed is edited by a global admin alone, its `editor` grantee refused the 404 `cell_not_found`; listing a root's proposals needs a moderator role there (a reference-spine case)
- gated on `cell_relations` (the deleted-cell case also `cell_crud`, the system-cell case also `account_lifecycle`), and the proposal case on `cell_gated_create`, which only the reference spines declare; a backend declaring those skips already covers it
- the owner-guard case seeds the `cell_grant_role` holder with `suite_roles.cell_grant`, so a consumer's role there must be one its holder may grant on a cell it owns, with no grant authorizer refusing it
- the system-cell case purges a fresh account over the keeper's daemon token: a backend whose purge refuses an account that owns cells, or that has granted, fails it
