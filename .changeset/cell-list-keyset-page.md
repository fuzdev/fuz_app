---
'@fuzdev/fuz_app': minor
---

break: `cell_list` pages by keyset cursor and answers `{items, next_cursor, cell_grants?}`

- `cell_list` takes `cursor` (the previous page's `next_cursor`, absent or `null` for the first page) in place of `offset`, and answers `{items, next_cursor}` in place of `{cells}`; `cell_grants` stays beside them on the `shared_with: 'me'` path. A row added between two fetches, or edited under `order_by: 'created_at'`, no longer repeats or skips one on the next page; under `'updated_at'` an edit moves its row (`CellListInput`)
- a cursor names its list and the order that minted it, `v1.<tag>.<micros>.<id>` with the tag `cell_cd`, `cell_ca`, `cell_ud` or `cell_ua` (`cell_list_order_tag`, `CELL_LIST_CURSOR_GRAMMAR`, `CellListCursor`); a cursor off that grammar (another list's, an untagged one, micros past 9999), or naming another `order_by` / `order_direction` than the request's, is `invalid_params` with the reason `cursor_invalid`
- `order_by: 'updated_at'` orders by `COALESCE(updated_at, created_at)`, so a never-edited cell sorts by its creation, where it sorted after every edited cell
- an `ids` batch is never paged: it answers every live cell named that the caller may view, up to `CELL_LIST_LIMIT_MAX`, with `next_cursor: null`, where it answered the default page of 50. `limit`, `cursor`, `order_by` or `order_direction` beside `ids` is `invalid_params` with the reason `cell_list_ids_unpaged` (`ERROR_CELL_LIST_IDS_UNPAGED`); the other filters still combine with it
- a caller with no acting actor that is authenticated (an account with several actors naming none in `acting`) is refused `created_by` and `shared_with` with `cell_list_created_by_requires_auth` and `cell_list_shared_with_requires_auth`, as an unauthenticated one is, where it was served
- `query_cell_list` returns one page's rows, each a `CellListRow` (the `CellRow` with the caller's level, `access`, and its position, `page_micros`), and takes `after` (a parsed cursor's position) in place of `offset`; its `limit` is the rows read. Build the page with `to_list_page(rows, limit, to_item, cell_list_order_tag(order_by, order_direction))`
- the `SPINE_LIST_PAGING` census lists `cell_list` as `cursor`, with its tags

break: a cell answers `updated_by` and `grant_count` by the caller's level

- every output carrying a `CellJson` (`cell_create`, `cell_get`, `cell_update`, `cell_clone`, `cell_list`) answers `updated_by` as `null` to a caller below edit on the cell, and `grant_count` as `null` to one below manage; `CellJson.grant_count` is nullable. `created_by` is unchanged
- `to_cell_json(row, access)` takes the caller's level, required

feat: `cell_list` filters by `parent_id`

- `parent_id` lists the children of one cell, each still gated by view; it declares `id_access: view`

break: every list cursor names its list: `v1.<tag>.<micros>.<id>`

- `invite_list` mints `v1.invite_cd.<micros>.<id>` and `admin_session_list` `v1.session_cd.<micros>.<id>`, where both minted `v1.<micros>.<id>`. Cursors are opaque to clients, but one saved before the change is refused with `cursor_invalid`: page again from the start. Each list refuses every other list's cursor, and every list refuses micros past 9999-12-31 (`LIST_PAGE_MICROS_MAX`) at params validation, where such a cursor reached the query
- `db/list_page.ts`: a list declares a `ListPageCursorGrammar` (its tags, `<list>_<order>`, and its id kind) and builds its wire schema with `list_page_cursor_schema`; `INVITE_LIST_CURSOR_GRAMMAR` (`auth/invite_schema.ts`) and `ADMIN_SESSION_LIST_CURSOR_GRAMMAR` (`auth/account_schema.ts`) are the spine's. `ListPageCursor`, `ListPageHashCursor`, `LIST_PAGE_CURSOR_REGEX`, `LIST_PAGE_HASH_CURSOR_REGEX`, `LIST_PAGE_CURSOR_LENGTH_MAX` and `LIST_PAGE_HASH_CURSOR_LENGTH_MAX` are removed: build the schema, `list_page_cursor_regex` and `list_page_cursor_length_max` from a grammar
- `encode_list_page_cursor(position, tag)` and `to_list_page(rows, limit, to_item, tag)` take the tag, required, and throw for a row whose sort key is before 1970 or past 9999, which no cursor can carry; `parse_list_page_cursor(cursor, grammar)` answers `{tag, position}` or `null`
- `list_page_key_micros_sql`, `list_page_key_order_sql` and `list_page_key_after_sql` build a page over any sort key and `ListPageDirection`
- `ListPagingEntry` gains `tags`: a `cursor` entry names its tags, and the census refuses a cursor entry without them and a tag two lists share
