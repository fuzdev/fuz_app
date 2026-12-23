/**
 * Queries on `cell_member`: a list's members, a row for each
 * `(list_id, position) → member_id`. `position` is a fractional index, ordered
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
	list_page_natural_order_sql,
	list_page_key_micros_sql,
	list_page_natural_after_sql,
	type ListPagePosition
} from './list_page.ts';

export interface CellMemberRow {
	list_id: Uuid;
	position: string;
	member_id: Uuid;
	created_at: string;
}

/**
 * The `cell_member` columns, named so that a read fails when the database lacks one
 * (`CELL_COLUMNS`). Keep in sync with `CellMemberRow`, the DDL in
 * `db/cell_migrations/full_cell_schema.sql`, and the order of the Rust twin's
 * `member_columns` (`fuz_cell`).
 */
export const CELL_MEMBER_COLUMNS = [
	'list_id',
	'position',
	'member_id',
	'created_at'
] as const satisfies ReadonlyArray<keyof CellMemberRow>;

/** The timestamp override by row qualifier: `''` for a bare read, `m` for one joined to `cell`. */
const cell_member_expr = iso8601_timestamp_expr(CELL_MEMBER_COLUMNS, ['created_at']);

export interface CellMemberInsertQueryInput {
	list_id: Uuid;
	position: string;
	member_id: Uuid;
}

/**
 * Insert a member at `position`.
 *
 * Throws the driver's unique violation (`is_pg_unique_violation`) when the position is
 * taken. The member there can be one the list reads leave out.
 */
export const query_cell_member_insert = async (
	deps: QueryDeps,
	input: CellMemberInsertQueryInput
): Promise<CellMemberRow> => {
	const row = await deps.db.query_one<CellMemberRow>(
		`INSERT INTO cell_member (list_id, position, member_id)
		 VALUES ($1, $2, $3)
		 RETURNING ${columns_sql(CELL_MEMBER_COLUMNS, cell_member_expr(''))}`,
		[input.list_id, input.position, input.member_id]
	);
	return assert_row(row, 'INSERT INTO cell_member');
};

/**
 * Move a member to another position in its list.
 *
 * Throws the driver's unique violation (`is_pg_unique_violation`) when `position_new` is
 * taken by another member.
 *
 * @returns the row as written, or `null` when `position_old` is empty or its member's cell is soft-deleted or hidden from `caller`, even when `position_new` is taken
 */
export const query_cell_member_move = async (
	deps: QueryDeps,
	caller: CellCaller,
	list_id: Uuid,
	position_old: string,
	position_new: string
): Promise<CellMemberRow | null> => {
	// The view check is in the `WHERE`: made after the write, a collision would tell a
	// hidden slot from an empty one.
	const row = await deps.db.query_one<CellMemberRow>(
		`WITH ${caller_role_grants_cte('$6', '$7')}
		 UPDATE cell_member
		 SET position = $3
		 WHERE list_id = $1 AND position = $2
		   AND EXISTS (
		     SELECT 1 FROM cell c
		     WHERE c.id = cell_member.member_id
		       AND c.deleted_at IS NULL
		       AND ${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })}
		   )
		 RETURNING ${columns_sql(CELL_MEMBER_COLUMNS, cell_member_expr(''))}`,
		[list_id, position_old, position_new, ...cell_caller_params(caller)]
	);
	return row ?? null;
};

/**
 * Remove the member at a position. It takes no caller, so it also removes one whose cell
 * is hidden from the caller or soft-deleted, which `query_cell_member_move` doesn't reach.
 *
 * @returns the removed row, or `null` when the position is empty
 */
export const query_cell_member_remove = async (
	deps: QueryDeps,
	list_id: Uuid,
	position: string
): Promise<CellMemberRow | null> => {
	const row = await deps.db.query_one<CellMemberRow>(
		`DELETE FROM cell_member WHERE list_id = $1 AND position = $2
		 RETURNING ${columns_sql(CELL_MEMBER_COLUMNS, cell_member_expr(''))}`,
		[list_id, position]
	);
	return row ?? null;
};

/**
 * A list's members, ordered by `position` bytewise. Leaves out a member whose cell is
 * soft-deleted or hidden from `caller`, before the limit.
 *
 * @param options.limit - omitted, every member
 * @param options.position_after - reads only the positions after this one
 */
export const query_cell_member_list_for_list = async (
	deps: QueryDeps,
	caller: CellCaller,
	list_id: Uuid,
	options?: { limit?: number; position_after?: string }
): Promise<Array<CellMemberRow>> => {
	const limit = options?.limit ?? null;
	const position_after = options?.position_after ?? null;
	return deps.db.query<CellMemberRow>(
		`WITH ${caller_role_grants_cte('$6', '$7')}
		 SELECT ${qualify_columns(CELL_MEMBER_COLUMNS, 'm', cell_member_expr('m'))} FROM cell_member m
		 JOIN cell c ON c.id = m.member_id
		 WHERE m.list_id = $1
		   AND c.deleted_at IS NULL
		   AND ${can_view_cell_sql('c', { is_admin: '$4', actor_id: '$5' })}
		   AND ($3::text IS NULL OR m.position > $3)
		 ORDER BY m.position ASC
		 LIMIT $2`,
		[list_id, limit, position_after, ...cell_caller_params(caller)]
	);
};

/** A member row with its `created_at` in microseconds, for the page cursor. */
export interface CellMemberEdgeRow extends CellMemberRow {
	page_micros: string;
}

/**
 * The member rows that hold a cell, one for each position it has in each list, oldest
 * first by `created_at`, then by list id, then by position bytewise. Leaves out a row
 * whose list is soft-deleted or hidden from `caller`, before the limit.
 *
 * @param options.limit - omitted, every row
 * @param options.after - reads only the rows after this one: its `page_micros` and list id, and its position
 */
export const query_cell_member_list_for_member = async (
	deps: QueryDeps,
	caller: CellCaller,
	member_id: Uuid,
	options?: { limit?: number; after?: { edge: ListPagePosition; position: string } }
): Promise<Array<CellMemberEdgeRow>> => {
	const after = options?.after;
	const after_sql = after
		? `AND ${list_page_natural_after_sql(
				{ created_at: 'm.created_at', id: 'm.list_id', key: 'm.position' },
				{ micros: 7, id: 8, key: 9 },
				'asc'
			)}`
		: '';
	return deps.db.query<CellMemberEdgeRow>(
		`WITH ${caller_role_grants_cte('$5', '$6')}
		 SELECT ${qualify_columns(CELL_MEMBER_COLUMNS, 'm', cell_member_expr('m'))},
		   ${list_page_key_micros_sql('m.created_at')} AS page_micros
		 FROM cell_member m
		 JOIN cell p ON p.id = m.list_id
		 WHERE m.member_id = $1
		   AND p.deleted_at IS NULL
		   AND ${can_view_cell_sql('p', { is_admin: '$3', actor_id: '$4' })}
		   ${after_sql}
		 ORDER BY ${list_page_natural_order_sql('m.created_at', 'm.list_id', 'm.position', 'asc')}
		 LIMIT $2`,
		[
			member_id,
			options?.limit ?? null,
			...cell_caller_params(caller),
			...(after ? [after.edge.micros, after.edge.id, after.position] : [])
		]
	);
};
