/**
 * Raw queries against the `cell_item` table.
 *
 * Ordered-child membership: each row is `(parent_id, position) → child_id`.
 * `position` is opaque text (fractional-indexing key) — lex ordering is
 * the contract. The PK on `(parent_id, position)` enforces one cell per
 * slot but allows the same `child_id` to appear at multiple positions
 * (the primitive is JSON-array-shaped — ordered multiset, not set;
 * domain dedup rules ride on top).
 *
 * Reads filter both endpoints by `cell.deleted_at IS NULL` so items
 * dangling off a soft-deleted cell don't surface, and the list reads apply
 * the view predicate (`db/cell_access_sql.ts`) to the far end before `LIMIT` —
 * a page is up to `limit` edges whose far end the caller can view.
 *
 * `query_cell_item_insert` returns the inserted row OR throws the
 * underlying `23505` (Postgres unique violation) on a `(parent_id,
 * position)` collision. Handlers convert this into the
 * `cell_item_position_taken` JSON-RPC error so the client retries with a
 * refreshed bracket.
 *
 * @module
 */

import type { QueryDeps } from './query_deps.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { assert_row } from './assert_row.ts';
import { columns_sql, iso8601_timestamp_expr, qualify_columns } from './sql_columns.ts';
import {
	can_view_cell_sql,
	caller_role_grants_cte,
	cell_viewer_params,
	type CellViewer
} from './cell_access_sql.ts';
import {
	list_page_natural_order_sql,
	list_page_natural_collate_sql,
	list_page_key_micros_sql,
	list_page_natural_after_sql,
	type ListPagePosition
} from './list_page.ts';

/** Row shape returned by `cell_item` SELECTs. */
export interface CellItemRow {
	parent_id: Uuid;
	position: string;
	child_id: Uuid;
	created_at: string;
}

/**
 * The full `cell_item` column set, named explicitly so a row read fails
 * loud on schema drift (see `CELL_COLUMNS` in `db/cell_queries.ts`). Column
 * order mirrors the Rust twin's `item_columns(alias)` (`fuz_cell`). Keep in
 * sync with `CellItemRow` and the `cell_item` DDL in `db/cell_ddl.ts`.
 */
export const CELL_ITEM_COLUMNS = [
	'parent_id',
	'position',
	'child_id',
	'created_at'
] as const satisfies ReadonlyArray<keyof CellItemRow>;

/** The `cell_item` timestamp override, by row qualifier (`''` bare, `i` for the cell-joined reads). */
const cell_item_expr = iso8601_timestamp_expr(CELL_ITEM_COLUMNS, ['created_at']);

/** Input for `query_cell_item_insert`. */
export interface CellItemInsertQueryInput {
	parent_id: Uuid;
	position: string;
	child_id: Uuid;
}

/**
 * Insert one item row at the caller-supplied `position`.
 *
 * Throws on `(parent_id, position)` collision (Postgres `23505`); handler
 * callers detect via `is_pg_unique_violation` and surface as
 * `cell_item_position_taken`. Helper-side jitter (`fractional_index`)
 * makes the collision rate negligible at realistic UX concurrency, so
 * the throw is the cold-path safety net, not the hot path.
 *
 * @mutates `cell_item` - inserts one row
 */
export const query_cell_item_insert = async (
	deps: QueryDeps,
	input: CellItemInsertQueryInput
): Promise<CellItemRow> => {
	const row = await deps.db.query_one<CellItemRow>(
		`INSERT INTO cell_item (parent_id, position, child_id)
		 VALUES ($1, $2, $3)
		 RETURNING ${columns_sql(CELL_ITEM_COLUMNS, cell_item_expr(''))}`,
		[input.parent_id, input.position, input.child_id]
	);
	return assert_row(row, 'INSERT INTO cell_item');
};

/**
 * Move an item row from `position_old` to `position_new` (same parent),
 * reaching only a slot the forward list shows `viewer`.
 *
 * The child's liveness and the view predicate (`can_view_cell_sql`) sit in
 * the UPDATE's own `WHERE`, so one statement decides under the slot's row
 * lock, reading the child's visibility from the statement's snapshot: a slot whose child is tombstoned or hidden from `viewer` matches no
 * row and answers `null`, exactly as an empty slot does, whether or not
 * `position_new` is taken. A check after the write would refuse a hidden
 * slot moved onto a taken position as a collision and so tell it from an
 * empty one.
 *
 * Throws `23505` when a matched row collides with an existing row at
 * `position_new`, so handlers can surface `cell_item_position_taken`. The
 * caller-supplied `position_new` is what fractional-indexing produced for
 * the new slot — collisions are rare but the error path keeps the client
 * truthful. The parent-edit gate is the caller's responsibility.
 *
 * @param deps - query deps
 * @param viewer - who is moving; `CELL_VIEWER_UNRESTRICTED` filters nothing
 * @param parent_id - parent cell id
 * @param position_old - the slot to move
 * @param position_new - the slot to move it to
 * @returns the updated row, or `null` when no slot at `position_old` holds a
 *   live child `viewer` may view (including a race with a deleter)
 * @mutates `cell_item` - updates one row's `position`
 */
export const query_cell_item_move = async (
	deps: QueryDeps,
	viewer: CellViewer,
	parent_id: Uuid,
	position_old: string,
	position_new: string
): Promise<CellItemRow | null> => {
	const row = await deps.db.query_one<CellItemRow>(
		`WITH ${caller_role_grants_cte('$6', '$7')}
		 UPDATE cell_item
		 SET position = $3
		 WHERE parent_id = $1 AND position = $2
		   AND EXISTS (
		     SELECT 1 FROM cell c
		     WHERE c.id = cell_item.child_id
		       AND c.deleted_at IS NULL
		       AND ${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })}
		   )
		 RETURNING ${columns_sql(CELL_ITEM_COLUMNS, cell_item_expr(''))}`,
		[parent_id, position_old, position_new, ...cell_viewer_params(viewer)]
	);
	return row ?? null;
};

/**
 * Delete one item row by `(parent_id, position)`. Returns the deleted
 * row so callers can audit `child_id` after the delete without a
 * pre-fetch.
 *
 * @returns the deleted row, or `null` when nothing matched
 * @mutates `cell_item` - deletes one row
 */
export const query_cell_item_delete = async (
	deps: QueryDeps,
	parent_id: Uuid,
	position: string
): Promise<CellItemRow | null> => {
	const row = await deps.db.query_one<CellItemRow>(
		`DELETE FROM cell_item WHERE parent_id = $1 AND position = $2
		 RETURNING ${columns_sql(CELL_ITEM_COLUMNS, cell_item_expr(''))}`,
		[parent_id, position]
	);
	return row ?? null;
};

/**
 * Forward items list (`parent.items[]`), ordered by `position` compared
 * bytewise (`COLLATE "C"`, the order a fractional index needs, whatever the
 * database's collation).
 *
 * Up to `limit` items whose child is live and one `viewer` may view
 * (`can_view_cell_sql`, applied before the limit); `position_after` pages on.
 * The parent-view gate is the caller's responsibility.
 *
 * @param deps - query deps
 * @param viewer - who is reading; `CELL_VIEWER_UNRESTRICTED` filters nothing
 * @param parent_id - parent cell id
 * @param options - `limit` caps the row count (omitted = unbounded);
 *   `position_after` resumes after a position (keyset pagination)
 * @returns matching rows in bytewise `position` order
 */
export const query_cell_item_list_for_parent = async (
	deps: QueryDeps,
	viewer: CellViewer,
	parent_id: Uuid,
	options?: { limit?: number; position_after?: string }
): Promise<Array<CellItemRow>> => {
	const limit = options?.limit ?? null;
	const position_after = options?.position_after ?? null;
	return deps.db.query<CellItemRow>(
		`WITH ${caller_role_grants_cte('$6', '$7')}
		 SELECT ${qualify_columns(CELL_ITEM_COLUMNS, 'i', cell_item_expr('i'))} FROM cell_item i
		 JOIN cell c ON c.id = i.child_id
		 WHERE i.parent_id = $1
		   AND c.deleted_at IS NULL
		   AND ${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })}
		   AND ($3::text IS NULL OR ${list_page_natural_collate_sql('i.position')} > $3)
		 ORDER BY ${list_page_natural_collate_sql('i.position')} ASC
		 LIMIT $2`,
		[parent_id, limit, position_after, ...cell_viewer_params(viewer)]
	);
};

/** A reverse-list item row, with its `created_at` in micros, the cursor's edge position. */
export interface CellItemEdgeRow extends CellItemRow {
	page_micros: string;
}

/**
 * Reverse items list (`child.lists[]`), oldest item first: the item row's
 * `created_at`, then its parent's id, then its position bytewise — the order
 * the `item_ca` cursor (`CELL_ITEM_LIST_CHILD_CURSOR_GRAMMAR`) pages.
 *
 * Up to `limit` items whose parent is live and one `viewer` may view —
 * filtered before the limit (`can_view_cell_sql`), so parents the caller
 * can't see never crowd out ones it can. `after` pages on, past the item at
 * that `(created_at, parent_id, position)`. The child-view gate is the
 * caller's responsibility.
 *
 * @param deps - query deps
 * @param viewer - who is reading; `CELL_VIEWER_UNRESTRICTED` filters nothing
 * @param child_id - child cell id
 * @param options - `limit` caps the row count (omitted = unbounded); `after`
 *   resumes after an item: its `created_at` micros and parent id, and its position
 * @returns matching rows, oldest item first, each with its `page_micros`
 */
export const query_cell_item_list_for_child = async (
	deps: QueryDeps,
	viewer: CellViewer,
	child_id: Uuid,
	options?: { limit?: number; after?: { edge: ListPagePosition; position: string } }
): Promise<Array<CellItemEdgeRow>> => {
	const after = options?.after;
	const after_sql = after
		? `AND ${list_page_natural_after_sql(
				{ created_at: 'i.created_at', id: 'i.parent_id', key: 'i.position' },
				{ micros: 7, id: 8, key: 9 },
				'asc'
			)}`
		: '';
	return deps.db.query<CellItemEdgeRow>(
		`WITH ${caller_role_grants_cte('$5', '$6')}
		 SELECT ${qualify_columns(CELL_ITEM_COLUMNS, 'i', cell_item_expr('i'))},
		   ${list_page_key_micros_sql('i.created_at')} AS page_micros
		 FROM cell_item i
		 JOIN cell p ON p.id = i.parent_id
		 WHERE i.child_id = $1
		   AND p.deleted_at IS NULL
		   AND ${can_view_cell_sql('p', { is_admin: '$3', actor_id: '$4' })}
		   ${after_sql}
		 ORDER BY ${list_page_natural_order_sql('i.created_at', 'i.parent_id', 'i.position', 'asc')}
		 LIMIT $2`,
		[
			child_id,
			options?.limit ?? null,
			...cell_viewer_params(viewer),
			...(after ? [after.edge.micros, after.edge.id, after.position] : [])
		]
	);
};
