---
'@fuzdev/fuz_app': minor
---

refactor: a proposal apply reads its author's authority through `query_actor_authority_context`

- breaking: `load_cell_proposal_author` (`auth/cell_proposal_staging.ts`) is removed; `require_cell_proposal_author_edits` reads the author with `query_actor_authority_context` (`auth/role_grant_offer_queries.ts`), which read the same rows, as the Rust twin does
