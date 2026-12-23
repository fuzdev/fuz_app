/**
 * Queries on `cell_field`: named edges from one cell to another, a row for each
 * `(source_id, name) → target_id`. A source has one target per name. For several,
 * point the name at a cell and list them as its members (`db/cell_member_queries.ts`).
 *
 * No query checks that a cell whose id it takes is live, or that the caller has access to
 * it: gate each first. No write moves the source's `revision`: lock the source before the write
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

export interface CellFieldRow {
	source_id: Uuid;
	name: string;
	target_id: Uuid;
	created_at: string;
}

/**
 * The `cell_field` columns, named so that a read fails when the database lacks one
 * (`CELL_COLUMNS`). Keep in sync with `CellFieldRow`, the DDL in
 * `db/cell_migrations/full_cell_schema.sql`, and the order of the Rust twin's
 * `field_columns` (`fuz_cell`).
 */
export const CELL_FIELD_COLUMNS = [
	'source_id',
	'name',
	'target_id',
	'created_at'
] as const satisfies ReadonlyArray<keyof CellFieldRow>;

/** The timestamp override by row qualifier: `''` for a bare read, `f` for one joined to `cell`. */
const cell_field_expr = iso8601_timestamp_expr(CELL_FIELD_COLUMNS, ['created_at']);

export interface CellFieldSetQueryInput {
	source_id: Uuid;
	name: string;
	target_id: Uuid;
}

/**
 * Point the source's `name` at a target, replacing the one it had. Setting a name
 * again resets its `created_at`, even to the same target.
 *
 * @returns the row as written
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
 * Remove a field.
 *
 * @returns the removed row, or `null` when the source has no field of that name
 */
export const query_cell_field_remove = async (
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
 * A source's fields, ordered by `name` bytewise. Leaves out a field whose target is
 * soft-deleted or hidden from `caller`, before the limit.
 *
 * @param options.limit - omitted, every field
 * @param options.name_after - reads only the names after this one
 */
export const query_cell_field_list_for_source = async (
	deps: QueryDeps,
	caller: CellCaller,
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
		   AND ($3::text IS NULL OR f.name > $3)
		 ORDER BY f.name ASC
		 LIMIT $2`,
		[source_id, limit, name_after, ...cell_caller_params(caller)]
	);
};

/** A field row with its `created_at` in microseconds, for the page cursor. */
export interface CellFieldEdgeRow extends CellFieldRow {
	page_micros: string;
}

/**
 * The fields that point at a target, oldest first by `created_at`, then by source
 * id, then by name bytewise. Leaves out a field whose source is soft-deleted or hidden from
 * `caller`, before the limit.
 *
 * @param options.limit - omitted, every field
 * @param options.after - reads only the fields after this one: its `page_micros` and source id, and its name
 */
export const query_cell_field_list_for_target = async (
	deps: QueryDeps,
	caller: CellCaller,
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
			...cell_caller_params(caller),
			...(after ? [after.edge.micros, after.edge.id, after.name] : [])
		]
	);
};
