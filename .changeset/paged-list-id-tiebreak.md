---
'@fuzdev/fuz_app': patch
---

fix: `query_cell_list`, `query_cell_list_by_kind`, `query_role_grant_offer_list`, and `query_role_grant_offer_history_for_account` order on `id` after their timestamp, so a page boundary between equal timestamps never repeats or skips a row (the Rust spine matches)
