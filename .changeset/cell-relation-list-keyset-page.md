---
'@fuzdev/fuz_app': minor
---

break: `cell_item_list` and `cell_field_list` page by keyset cursor, both directions, and answer `{items, next_cursor, cells?}`

- `cell_item_list` takes `cursor` (the previous page's `next_cursor`, absent or `null` for the first page) in place of `position_after`, forward (`parent_id`) and reverse (`child_id`) alike; `cell_field_list` takes it in place of `name_after`, forward (`source_id`) and reverse (`target_id`). Both answer `{items, next_cursor}`; `cell_field_list` answered `{fields}`. The reverse lists, which had no cursor, page too
- the cursors: forward `v1.item_pa.<position>` and `v1.field_na.<name>`, in the key's order compared bytewise; reverse `v1.item_ca.<micros>.<parent_id>.<position>` and `v1.field_ca.<micros>.<source_id>.<name>`, oldest edge first, then the far end's id, then the key. A cursor off both grammars of its verb is refused at params validation, and one of the other direction by the handler, both `invalid_params` with the reason `cursor_invalid` (`CellItemListCursor`, `CellFieldListCursor`, `CELL_ITEM_LIST_PARENT_CURSOR_GRAMMAR`, `CELL_ITEM_LIST_CHILD_CURSOR_GRAMMAR`, `CELL_FIELD_LIST_SOURCE_CURSOR_GRAMMAR`, `CELL_FIELD_LIST_TARGET_CURSOR_GRAMMAR`)
- the forward lists order by `position` and `name` bytewise (`COLLATE "C"`): on an `en_US.UTF-8` PostgreSQL a mixed-case position (`a` before `B`) or an underscored name sorted by the locale, and now sorts bytewise as the fractional index means. A name is compared under an expression `COLLATE "C"`; a position takes it from its column (`cell_item.position TEXT COLLATE "C"`), so a database that ran `full_cell_schema` before that column change orders positions by its own collation until migrated (see the `fuz_cell` schema entry)
- `with_cells: true` adds `cells`: each distinct far end of the page's edges once, in the order the edges first name it, as the caller may see it (`CellJson` with its level's two nulls). Beside a `limit` past `CELL_LIST_LIMIT_MAX` (200) it is `invalid_params` with the reason `cell_relation_list_with_cells_limit` (`ERROR_CELL_RELATION_LIST_WITH_CELLS_LIMIT`, `auth/cell_relation_list_limit.ts`)
- `query_cell_item_list_for_child` and `query_cell_field_list_for_target` take `after` and return rows with `page_micros` (`CellItemEdgeRow`, `CellFieldEdgeRow`)

break: `cell_grant_list` pages by keyset cursor and answers `{items, next_cursor}`

- `cell_grant_list` takes `limit` (default `CELL_GRANT_LIST_LIMIT_DEFAULT`, 50, max `CELL_GRANT_LIST_LIMIT_MAX`, 200) and `cursor` (`v1.grant_ca.<micros>.<grant_id>`, oldest first, `CELL_GRANT_LIST_CURSOR_GRAMMAR`), and answers `{items, next_cursor}` in place of `{grants}`, which held every grant on the cell
- `query_cell_grant_list_for_cell` takes `{limit, after}` and returns `CellGrantPageRow`s; omitted, it still reads every grant

break: `db/list_page.ts` cursors carry a natural key

- `ListPageCursorGrammar.id_kind` may be `null`, and a grammar may name a `natural_kind` (`ListPageNaturalKind`, `'position'` or `'name'`): `<key>` alone, or `<micros>.<id>.<key>` beside an id kind. Read one with `parse_list_page_natural_cursor`, mint one with `encode_list_page_natural_cursor`, page with `to_list_page_natural`; `list_page_natural_collate_sql`, `list_page_natural_after_sql` and `list_page_natural_order_sql` build the SQL. `list_page_cursor_schema` takes one grammar or several, for a verb that reads a list both ways
- the `SPINE_LIST_PAGING` census lists `cell_item_list`, `cell_field_list` and `cell_grant_list` as `cursor`, with their tags

break: `CellJson` and its pieces move to `auth/cell_json_schema.ts`

- `CellJson`, `CellVisibility`, `CellPath`, `CellRevision`, `CELL_PATH_LENGTH_MAX`, `CELL_KIND_LENGTH_MAX` and `CELL_REVISION_MAX` moved out of `auth/cell_action_specs.ts`, so the relation specs answer cells without a module cycle: import them from there
