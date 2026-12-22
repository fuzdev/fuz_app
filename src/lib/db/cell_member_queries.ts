/**
 * Raw queries against the `cell_member` table.
 *
 * List membership: each row is `(list_id, position) → member_id`.
 * `position` is opaque text (fractional-indexing key) — lex ordering is
 * the contract. The PK on `(list_id, position)` enforces one cell per
 * slot but allows the same `member_id` to appear at multiple positions
 * (the primitive is JSON-array-shaped — ordered multiset, not set;
 * domain dedup rules ride on top).
 *
 * Reads filter both endpoints by `cell.deleted_at IS NULL` so members
 * dangling off a soft-deleted cell don't surface, and the list reads apply
 * the view predicate (`db/cell_access_sql.ts`) to the far end before `LIMIT` —
 * a page is up to `limit` edges whose far end the caller can view.
 *
 * `query_cell_member_insert` returns the inserted row OR throws the
 * underlying `23505` (Postgres unique violation) on a `(list_id,
 * position)` collision. Handlers convert this into the
 * `cell_member_position_taken` JSON-RPC error so the client retries with a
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
	cell_caller_params,
	type CellCaller
} from './cell_access_sql.ts';
import {
	list_page_natural_order_sql,
	list_page_key_micros_sql,
	list_page_natural_after_sql,
	type ListPagePosition
} from './list_page.ts';

/** Row shape returned by `cell_member` SELECTs. */
export interface CellMemberRow {
	list_id: Uuid;
	position: string;
	member_id: Uuid;
	created_at: string;
}

/**
 * The full `cell_member` column set, named explicitly so a row read fails
 * loud on schema drift (see `CELL_COLUMNS` in `db/cell_queries.ts`). Column
 * order mirrors the Rust twin's `member_columns(alias)` (`fuz_cell`). Keep in
 * sync with `CellMemberRow` and the `cell_member` DDL in
 * `db/cell_migrations/full_cell_schema.sql`.
 */
export const CELL_MEMBER_COLUMNS = [
	'list_id',
	'position',
	'member_id',
	'created_at'
] as const satisfies ReadonlyArray<keyof CellMemberRow>;

/** The `cell_member` timestamp override, by row qualifier (`''` bare, `m` for the cell-joined reads). */
const cell_member_expr = iso8601_timestamp_expr(CELL_MEMBER_COLUMNS, ['created_at']);

/** Input for `query_cell_member_insert`. */
export interface CellMemberInsertQueryInput {
	list_id: Uuid;
	position: string;
	member_id: Uuid;
}

/**
 * Insert one member row at the caller-supplied `position`.
 *
 * Throws on `(list_id, position)` collision (Postgres `23505`); handler
 * callers detect via `is_pg_unique_violation` and surface as
 * `cell_member_position_taken`. Helper-side jitter (`fractional_index`)
 * makes the collision rate negligible at realistic UX concurrency, so
 * the throw is the cold-path safety net, not the hot path.
 *
 * @mutates `cell_member` - inserts one row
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
 * Move a member row from `position_old` to `position_new` (same list),
 * reaching only a slot the forward list shows `caller`.
 *
 * The member cell's liveness and the view predicate (`can_view_cell_sql`) sit in
 * the UPDATE's own `WHERE`, so one statement decides under the slot's row
 * lock, reading the member cell's visibility from the statement's snapshot: a slot whose member cell is tombstoned or hidden from `caller` matches no
 * row and answers `null`, exactly as an empty slot does, whether or not
 * `position_new` is taken. A check after the write would refuse a hidden
 * slot moved onto a taken position as a collision and so tell it from an
 * empty one.
 *
 * Throws `23505` when a matched row collides with an existing row at
 * `position_new`, so handlers can surface `cell_member_position_taken`. The
 * caller-supplied `position_new` is what fractional-indexing produced for
 * the new slot — collisions are rare but the error path keeps the client
 * truthful. The list-edit gate is the caller's responsibility.
 *
 * @param deps - query deps
 * @param caller - who is moving; `CELL_CALLER_UNRESTRICTED` filters nothing
 * @param list_id - list id
 * @param position_old - the slot to move
 * @param position_new - the slot to move it to
 * @returns the updated row, or `null` when no slot at `position_old` holds a
 *   live member cell `caller` may view (including a race with a deleter)
 * @mutates `cell_member` - updates one row's `position`
 */
export const query_cell_member_move = async (
	deps: QueryDeps,
	caller: CellCaller,
	list_id: Uuid,
	position_old: string,
	position_new: string
): Promise<CellMemberRow | null> => {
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
 * Remove one member row by `(list_id, position)`. Returns the removed
 * row so callers can audit `member_id` after the removal without a
 * pre-fetch.
 *
 * @returns the removed row, or `null` when nothing matched
 * @mutates `cell_member` - deletes one row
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
 * Forward members list (a list's members), ordered by `position` compared
 * bytewise: the column is `COLLATE "C"` (the order a fractional index needs,
 * whatever the database's collation), so the primary key serves the order and
 * the cursor's comparison.
 *
 * Up to `limit` members whose member cell is live and one `caller` may view
 * (`can_view_cell_sql`, applied before the limit); `position_after` pages on.
 * The list-view gate is the caller's responsibility.
 *
 * @param deps - query deps
 * @param caller - who is reading; `CELL_CALLER_UNRESTRICTED` filters nothing
 * @param list_id - list id
 * @param options - `limit` caps the row count (omitted = unbounded);
 *   `position_after` resumes after a position (keyset pagination)
 * @returns matching rows in bytewise `position` order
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

/** A reverse-list member row, with its `created_at` in micros, the cursor's edge position. */
export interface CellMemberEdgeRow extends CellMemberRow {
	page_micros: string;
}

/**
 * Reverse members list (the lists holding a cell), oldest member first: the member row's
 * `created_at`, then its list's id, then its position bytewise — the order
 * the `member_ca` cursor (`CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR`) pages.
 *
 * Up to `limit` members whose list is live and one `caller` may view —
 * filtered before the limit (`can_view_cell_sql`), so lists the caller
 * can't see never crowd out ones it can. `after` pages on, past the member at
 * that `(created_at, list_id, position)`. The gate on viewing the member cell is the
 * caller's responsibility.
 *
 * @param deps - query deps
 * @param caller - who is reading; `CELL_CALLER_UNRESTRICTED` filters nothing
 * @param member_id - member cell id
 * @param options - `limit` caps the row count (omitted = unbounded); `after`
 *   resumes after a member: its `created_at` micros and list id, and its position
 * @returns matching rows, oldest member first, each with its `page_micros`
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
