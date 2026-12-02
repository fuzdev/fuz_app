---
'@fuzdev/fuz_app': minor
---

fix: `cell_item_move` answers a slot whose child the caller can't view as an empty slot

- fix: an editor of a parent could move a slot holding a child they can't view and read that child's id in the answer; the move now reaches only the slots the forward `cell_item_list` shows the caller, so such a slot answers exactly as an empty one: 404 `cell_item not found`, reason `cell_not_found`, whether `new_position` is free or taken
- break: a slot whose child is tombstoned is no longer movable, by anyone, admins included; it was already absent from `cell_item_list`
- break: `query_cell_item_move` (`db/cell_item_queries.ts`) takes a `CellViewer` second, as the list queries do. To migrate: pass `cell_viewer_from_auth(auth)`, or `CELL_VIEWER_UNRESTRICTED` for a server-side move that filters nothing
- test: `describe_cell_relations_cross_tests` gains a case where non-admin accounts create root cells, `item move reaches listed slots only: a hidden-child slot answers as an empty slot`; consumers running it with non-admin roots refused must exclude it
