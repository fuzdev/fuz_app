---
'@fuzdev/fuz_app': minor
---

break: `query_cell_find` requires `data_bytes_max`. A `cell_find` page, and a `with_cells` page, can end before `limit` with a `next_cursor`; an `ids` batch too large for one answer is refused (`cell_find_ids_too_large`); and `cell_clone` refuses a cell of more JSON tokens than one request may hold. To migrate, read pages until `next_cursor` is null

- pass `query_cell_find` the bound `cell_find` uses, `CELL_FIND_DATA_BYTES_MAX`, or one of your own; its rows gain `page_next_id`, set on the last row when the bound cut the page
- `query_far_end_cells_json` takes the edges read, the page's limit and the far end of an edge, and answers the cells with how many edges to keep
- the cross-backend cell suites cover all of this, so a Rust backend fails them until it is built on a `fuz` with the byte bound
