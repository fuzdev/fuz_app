/**
 * Queries on `cell_item`: a list's items, a row for each
 * `(list_id, position) → item_id`. `position` is a fractional index, ordered
 * bytewise. A position holds one cell, and a cell can sit at several.
 *
 * No query checks that a cell whose id it takes is live, or that the caller has access to
 * it: gate each first. No write moves the list's `revision`: lock the list before the write
 * (`query_cell_lock_for_write`), and call `query_cell_bump_revision` after it.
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
	cell_caller_params,
	type CellCaller
} from './cell_access_sql.ts';
import {
	find_page_natural_order_sql,
	find_page_key_micros_sql,
	find_page_natural_after_sql,
	type FindPagePosition
} from './find_page.ts';

export interface CellItemRow {
	list_id: Uuid;
	position: string;
	item_id: Uuid;
	created_at: string;
}

/**
 * The `cell_item` columns, named so that a read fails when the database lacks one
 * (`CELL_COLUMNS`). Keep in sync with `CellItemRow`, the DDL in
 * `db/cell_migrations/full_cell_schema.sql`, and the order of the Rust twin's
 * `item_columns` (`fuz_cell`).
 */
export const CELL_ITEM_COLUMNS = [
	'list_id',
	'position',
	'item_id',
	'created_at'
] as const satisfies ReadonlyArray<keyof CellItemRow>;

/** The timestamp override by row qualifier: `''` for a bare read, `i` for one joined to `cell`. */
const cell_item_expr = iso8601_timestamp_expr(CELL_ITEM_COLUMNS, ['created_at']);

export interface CellItemInsertQueryInput {
	list_id: Uuid;
	position: string;
	item_id: Uuid;
}

/**
 * Insert an item at `position`.
 *
 * Throws the driver's unique violation (`is_pg_unique_violation`) when the position is
 * taken. The item there can be one the find reads leave out.
 */
export const query_cell_item_insert = async (
	deps: QueryDeps,
	input: CellItemInsertQueryInput
): Promise<CellItemRow> => {
	const row = await deps.db.query_one<CellItemRow>(
		`INSERT INTO cell_item (list_id, position, item_id)
		 VALUES ($1, $2, $3)
		 RETURNING ${columns_sql(CELL_ITEM_COLUMNS, cell_item_expr(''))}`,
		[input.list_id, input.position, input.item_id]
	);
	return assert_row(row, 'INSERT INTO cell_item');
};

/**
 * Move an item to another position in its list.
 *
 * Throws the driver's unique violation (`is_pg_unique_violation`) when `position_new` is
 * taken by another item.
 *
 * @returns the row as written, or `null` when `position_old` is empty or its item's cell is soft-deleted or hidden from `caller`, even when `position_new` is taken
 */
export const query_cell_item_move = async (
	deps: QueryDeps,
	caller: CellCaller,
	list_id: Uuid,
	position_old: string,
	position_new: string
): Promise<CellItemRow | null> => {
	// The view check is in the `WHERE`: made after the write, a collision would tell a
	// hidden slot from an empty one.
	const row = await deps.db.query_one<CellItemRow>(
		`WITH ${caller_role_grants_cte('$6', '$7')}
		 UPDATE cell_item
		 SET position = $3
		 WHERE list_id = $1 AND position = $2
		   AND EXISTS (
		     SELECT 1 FROM cell c
		     WHERE c.id = cell_item.item_id
		       AND c.deleted_at IS NULL
		       AND ${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })}
		   )
		 RETURNING ${columns_sql(CELL_ITEM_COLUMNS, cell_item_expr(''))}`,
		[list_id, position_old, position_new, ...cell_caller_params(caller)]
	);
	return row ?? null;
};

/**
 * Remove the item at a position. It takes no caller, so it also removes one whose cell
 * is hidden from the caller or soft-deleted, which `query_cell_item_move` doesn't reach.
 *
 * @returns the removed row, or `null` when the position is empty
 */
export const query_cell_item_remove = async (
	deps: QueryDeps,
	list_id: Uuid,
	position: string
): Promise<CellItemRow | null> => {
	const row = await deps.db.query_one<CellItemRow>(
		`DELETE FROM cell_item WHERE list_id = $1 AND position = $2
		 RETURNING ${columns_sql(CELL_ITEM_COLUMNS, cell_item_expr(''))}`,
		[list_id, position]
	);
	return row ?? null;
};

/**
 * A list's items, ordered by `position` bytewise. Leaves out an item whose cell is
 * soft-deleted or hidden from `caller`, before the limit.
 *
 * @param options.limit - omitted, every item
 * @param options.position_after - reads only the positions after this one
 */
export const query_cell_item_find_for_list = async (
	deps: QueryDeps,
	caller: CellCaller,
	list_id: Uuid,
	options?: { limit?: number; position_after?: string }
): Promise<Array<CellItemRow>> => {
	const limit = options?.limit ?? null;
	const position_after = options?.position_after ?? null;
	return deps.db.query<CellItemRow>(
		`WITH ${caller_role_grants_cte('$6', '$7')}
		 SELECT ${qualify_columns(CELL_ITEM_COLUMNS, 'i', cell_item_expr('i'))} FROM cell_item i
		 JOIN cell c ON c.id = i.item_id
		 WHERE i.list_id = $1
		   AND c.deleted_at IS NULL
		   AND ${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })}
		   AND ($3::text IS NULL OR i.position > $3)
		 ORDER BY i.position ASC
		 LIMIT $2`,
		[list_id, limit, position_after, ...cell_caller_params(caller)]
	);
};

/** An item row with its `created_at` in microseconds, for the page cursor. */
export interface CellItemEdgeRow extends CellItemRow {
	page_micros: string;
}

/**
 * The item rows that hold a cell, one for each position it has in each list, oldest
 * first by `created_at`, then by list id, then by position bytewise. Leaves out a row
 * whose list is soft-deleted or hidden from `caller`, before the limit.
 *
 * @param options.limit - omitted, every row
 * @param options.after - reads only the rows after this one: its `page_micros` and list id, and its position
 */
export const query_cell_item_find_for_item = async (
	deps: QueryDeps,
	caller: CellCaller,
	item_id: Uuid,
	options?: { limit?: number; after?: { edge: FindPagePosition; position: string } }
): Promise<Array<CellItemEdgeRow>> => {
	const after = options?.after;
	const after_sql = after
		? `AND ${find_page_natural_after_sql(
				{ created_at: 'i.created_at', id: 'i.list_id', key: 'i.position' },
				{ micros: 7, id: 8, key: 9 },
				'asc'
			)}`
		: '';
	return deps.db.query<CellItemEdgeRow>(
		`WITH ${caller_role_grants_cte('$5', '$6')}
		 SELECT ${qualify_columns(CELL_ITEM_COLUMNS, 'i', cell_item_expr('i'))},
		   ${find_page_key_micros_sql('i.created_at')} AS page_micros
		 FROM cell_item i
		 JOIN cell p ON p.id = i.list_id
		 WHERE i.item_id = $1
		   AND p.deleted_at IS NULL
		   AND ${can_view_cell_sql('p', { is_admin: '$3', actor_id: '$4' })}
		   ${after_sql}
		 ORDER BY ${find_page_natural_order_sql('i.created_at', 'i.list_id', 'i.position', 'asc')}
		 LIMIT $2`,
		[
			item_id,
			options?.limit ?? null,
			...cell_caller_params(caller),
			...(after ? [after.edge.micros, after.edge.id, after.position] : [])
		]
	);
};
