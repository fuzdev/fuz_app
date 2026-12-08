---
'@fuzdev/fuz_app': minor
---

feat: the keyset list-page shape and the list-paging census

- `db/list_page.ts`: the `{limit?, cursor?}` → `{items, next_cursor}` page shape (`list_page_output`), the server-minted `v1.<micros>.<id>` cursor (`encode_list_page_cursor`, `parse_list_page_cursor`), and the SQL a paged query builds from (`list_page_micros_sql`, `list_page_order_sql`, `list_page_after_sql`, `to_list_page`), newest first with the id breaking ties. The cursor's id is the table's id kind (`ListPageIdKind`): a UUID (`ListPageCursor`) or a 64-hex digest (`ListPageHashCursor`), each refusing the other's. Twin of the Rust `fuz_db::list_page`
- `testing/cross_backend/list_paging_census.ts`: every `*_list` method a backend mounts is named in a paging table with its shape (`cursor`, `offset`, `natural_key`, `capped`, `unbounded`, `bounded`) and, but for `cursor`, a reason; `SPINE_LIST_PAGING` is the spine's, inherited by consumers. A backend runs it with `assert_list_paging_census(methods, {table})` (or the pure `check_list_paging_census`) over its mounted method names; `describe_spine_cross_suites` doesn't run it. Twin of `fuz_testing::list_paging_census`
