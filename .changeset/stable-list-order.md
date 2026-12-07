---
'@fuzdev/fuz_app': patch
---

fix: stable list orders, and the census tables' one reason rule

- the cell grant lists, `query_session_list_for_account`, the account's token list, and the admin invite list tie-break on `id`; the db browser's table rows page by the primary key, so an offset never repeats or skips a row (the Rust spine matches)
- `has_reason` is exported from `testing/cross_backend/rate_limit_census.ts`, the one rule the rate, id-access, and id-seeding censuses hold their reasons to, blank by Unicode `White_Space` as on the Rust spine
