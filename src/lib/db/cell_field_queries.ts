/**
 * Raw queries against the `cell_field` table.
 *
 * Named-relation primitive: each row is `(source_id, name) → target_id`,
 * a JSON-object-shaped edge from one cell to another. `(source_id, name)`
 * is unique — one target per name per source. Multiplicity by composition
 * (target a collection cell whose `items[]` are the multi-valued tags),
 * not by allowing duplicate field rows.
 *
 * Reads filter both endpoints by `cell.deleted_at IS NULL` so relations
 * dangling off a soft-deleted cell don't surface to the live graph, and the
 * list reads apply the view predicate (`db/cell_access_sql.ts`) to the far end
 * before `LIMIT` — a page is up to `limit` edges whose far end the caller can
 * view.
 *
 * `query_cell_field_set` upserts on the `(source_id, name)` PK so
 * re-pointing a name updates `target_id` in place — JSON-object semantics
 * (`obj.foo = bar` overwrites whatever was there).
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

/** Row shape returned by `cell_field` SELECTs. */
export interface CellFieldRow {
	source_id: Uuid;
	name: string;
	target_id: Uuid;
	created_at: string;
}

/**
 * The full `cell_field` column set, named explicitly so a row read fails
 * loud on schema drift (see `CELL_COLUMNS` in `db/cell_queries.ts`). Column
 * order mirrors the Rust twin's `field_columns(alias)` (`fuz_cell`). Keep in
 * sync with `CellFieldRow` and the `cell_field` DDL in `db/cell_ddl.ts`.
 */
export const CELL_FIELD_COLUMNS = [
	'source_id',
	'name',
	'target_id',
	'created_at'
] as const satisfies ReadonlyArray<keyof CellFieldRow>;

/** The `cell_field` timestamp override, by row qualifier (`''` bare, `f` for the cell-joined reads). */
const cell_field_expr = iso8601_timestamp_expr(CELL_FIELD_COLUMNS, ['created_at']);

/** Input for `query_cell_field_set`. */
export interface CellFieldSetQueryInput {
	source_id: Uuid;
	name: string;
	target_id: Uuid;
}

/**
 * Insert or update a field row.
 *
 * UPSERT on `(source_id, name)` — re-setting the same name updates
 * `target_id` and bumps `created_at` (timestamp reflects last write).
 * Idempotent at the row level: caller can re-issue with the same input
 * without checking existence first.
 *
 * @param deps - query deps
 * @param input - source, name, target
 * @returns the inserted-or-updated row
 * @mutates `cell_field` - inserts or updates one row
 */
export const query_cell_field_set = async (
	deps: QueryDeps,
	input: CellFieldSetQueryInput
): Promise<CellFieldRow> => {
	const row = await deps.db.query_one<CellFieldRow>(
		`INSERT INTO cell_field (source_id, name, target_id)
		 VALUES ($1, $2, $3)
		 ON CONFLICT (source_id, name)
		 DO UPDATE SET target_id = EXCLUDED.target_id, created_at = NOW()
		 RETURNING ${columns_sql(CELL_FIELD_COLUMNS, cell_field_expr(''))}`,
		[input.source_id, input.name, input.target_id]
	);
	return assert_row(row, 'INSERT INTO cell_field');
};

/**
 * Delete a field row by primary key. Returns the deleted row so callers
 * can audit the prior target_id without a pre-fetch.
 *
 * @returns the deleted row, or `null` when no row matched (idempotent
 *   delete: a 200 response is correct even when nothing was deleted)
 * @mutates `cell_field` - deletes one row
 */
export const query_cell_field_delete = async (
	deps: QueryDeps,
	source_id: Uuid,
	name: string
): Promise<CellFieldRow | null> => {
	const row = await deps.db.query_one<CellFieldRow>(
		`DELETE FROM cell_field WHERE source_id = $1 AND name = $2
		 RETURNING ${columns_sql(CELL_FIELD_COLUMNS, cell_field_expr(''))}`,
		[source_id, name]
	);
	return row ?? null;
};

/**
 * Forward fields list (`source.fields[]`), ordered by `name` compared
 * bytewise (`COLLATE "C"`), so both spines' engines agree whatever the
 * database's collation.
 *
 * Up to `limit` fields whose target is live and one `viewer` may view
 * (`can_view_cell_sql`, applied before the limit); `name_after` pages on.
 * The source-view gate is the caller's responsibility.
 *
 * @param deps - query deps
 * @param viewer - who is reading; `CELL_VIEWER_UNRESTRICTED` filters nothing
 * @param source_id - source cell id
 * @param options - `limit` caps the row count (omitted = unbounded); `name_after`
 *   resumes after a name (keyset pagination)
 * @returns matching rows in bytewise `name` order
 */
export const query_cell_field_list_for_source = async (
	deps: QueryDeps,
	viewer: CellViewer,
	source_id: Uuid,
	options?: { limit?: number; name_after?: string }
): Promise<Array<CellFieldRow>> => {
	const limit = options?.limit ?? null;
	const name_after = options?.name_after ?? null;
	return deps.db.query<CellFieldRow>(
		`WITH ${caller_role_grants_cte('$6', '$7')}
		 SELECT ${qualify_columns(CELL_FIELD_COLUMNS, 'f', cell_field_expr('f'))} FROM cell_field f
		 JOIN cell t ON t.id = f.target_id
		 WHERE f.source_id = $1
		   AND t.deleted_at IS NULL
		   AND ${can_view_cell_sql('t', { is_admin: '$4', actor_id: '$5' })}
		   AND ($3::text IS NULL OR ${list_page_natural_collate_sql('f.name')} > $3)
		 ORDER BY ${list_page_natural_collate_sql('f.name')} ASC
		 LIMIT $2`,
		[source_id, limit, name_after, ...cell_viewer_params(viewer)]
	);
};

/** A reverse-list field row, with its `created_at` in micros, the cursor's edge position. */
export interface CellFieldEdgeRow extends CellFieldRow {
	page_micros: string;
}

/**
 * Reverse fields list (`target.upfields[]`), oldest field first: the field
 * row's `created_at` (a re-point resets it), then its source's id, then its
 * name bytewise — the order the `field_ca` cursor
 * (`CELL_FIELD_LIST_TARGET_CURSOR_GRAMMAR`) pages.
 *
 * Up to `limit` fields whose source is live and one `viewer` may view —
 * filtered before the limit (`can_view_cell_sql`), so sources the caller
 * can't see never crowd out ones it can. `after` pages on. The target-view
 * gate is the caller's responsibility.
 *
 * @param deps - query deps
 * @param viewer - who is reading; `CELL_VIEWER_UNRESTRICTED` filters nothing
 * @param target_id - target cell id
 * @param options - `limit` caps the row count (omitted = unbounded); `after`
 *   resumes after a field: its `created_at` micros and source id, and its name
 * @returns matching rows, oldest field first, each with its `page_micros`
 */
export const query_cell_field_list_for_target = async (
	deps: QueryDeps,
	viewer: CellViewer,
	target_id: Uuid,
	options?: { limit?: number; after?: { edge: ListPagePosition; name: string } }
): Promise<Array<CellFieldEdgeRow>> => {
	const after = options?.after;
	const after_sql = after
		? `AND ${list_page_natural_after_sql(
				{ created_at: 'f.created_at', id: 'f.source_id', key: 'f.name' },
				{ micros: 7, id: 8, key: 9 },
				'asc'
			)}`
		: '';
	return deps.db.query<CellFieldEdgeRow>(
		`WITH ${caller_role_grants_cte('$5', '$6')}
		 SELECT ${qualify_columns(CELL_FIELD_COLUMNS, 'f', cell_field_expr('f'))},
		   ${list_page_key_micros_sql('f.created_at')} AS page_micros
		 FROM cell_field f
		 JOIN cell s ON s.id = f.source_id
		 WHERE f.target_id = $1
		   AND s.deleted_at IS NULL
		   AND ${can_view_cell_sql('s', { is_admin: '$3', actor_id: '$4' })}
		   ${after_sql}
		 ORDER BY ${list_page_natural_order_sql('f.created_at', 'f.source_id', 'f.name', 'asc')}
		 LIMIT $2`,
		[
			target_id,
			options?.limit ?? null,
			...cell_viewer_params(viewer),
			...(after ? [after.edge.micros, after.edge.id, after.name] : [])
		]
	);
};
