---
'@fuzdev/fuz_app': patch
---

fix: stable list orders, and the census tables' one reason rule

- `query_cell_list`, `query_cell_list_by_kind`, `query_role_grant_offer_list`, `query_role_grant_offer_history_for_account`, the cell grant lists, `query_session_list_for_account`, the account's token list, and the admin invite list order on `id` after their timestamp, so a page boundary between equal timestamps never repeats or skips a row (the Rust spine matches)
- the db browser's table rows page by the primary key, qualified with the table so a bytea key orders by its bytes rather than its `<N bytes>` placeholder, and an offset never repeats or skips a row
- `has_reason` is exported from `testing/cross_backend/rate_limit_census.ts`, the one rule the rate, id-access, and id-seeding censuses hold their reasons to, blank by Unicode `White_Space` as on the Rust spine
