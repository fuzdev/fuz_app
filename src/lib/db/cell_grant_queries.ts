/**
 * Queries on `cell_grant`: who a cell is shared with, and at which level. A grant names
 * an actor, or a role that any actor may hold. The owner is `cell.created_by`, not a row here.
 *
 * No query checks the caller's access to the cell, or that the cell is live.
 *
 * @module
 */

import type { QueryDeps } from './query_deps.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { CellGrantLevel } from '../auth/cell_grant_action_specs.ts';
import { assert_row } from './assert_row.ts';
import { columns_sql, iso8601_timestamp_expr, qualify_columns } from './sql_columns.ts';
import {
	list_page_key_after_sql,
	list_page_key_order_sql,
	list_page_micros_sql,
	type ListPagePosition
} from './list_page.ts';
import {
	caller_role_grants_cte,
	cell_grant_admits_caller_sql,
	cell_caller_params,
	type CellCaller
} from './cell_access_sql.ts';

export interface CellGrantRow {
	id: Uuid;
	cell_id: Uuid;
	level: CellGrantLevel;
	actor_id: Uuid | null;
	role: string | null;
	scope_id: Uuid | null;
	granted_by: Uuid | null;
	created_at: string;
}

/**
 * The `cell_grant` columns, named so that a read fails when the database lacks one
 * (`CELL_COLUMNS`). Keep in sync with `CellGrantRow`, the DDL in
 * `db/cell_migrations/full_cell_schema.sql`, and the order of the Rust twin's
 * `grant_columns` (`fuz_cell`).
 */
export const CELL_GRANT_COLUMNS = [
	'id',
	'cell_id',
	'level',
	'actor_id',
	'role',
	'scope_id',
	'granted_by',
	'created_at'
] as const satisfies ReadonlyArray<keyof CellGrantRow>;

/** The timestamp override by row qualifier: `''` for a bare read, `g` for an aliased one. */
const cell_grant_expr = iso8601_timestamp_expr(CELL_GRANT_COLUMNS, ['created_at']);

/**
 * Who a grant names: one actor, or every actor holding `role` at `scope_id`. A `null`
 * `scope_id` matches the role held at any scope or globally. A scope id doesn't match a
 * global holder.
 */
export type CellGrantPrincipalQueryInput =
	{ kind: 'actor'; actor_id: Uuid } | { kind: 'role'; role: string; scope_id: Uuid | null };

export interface CellGrantCreateQueryInput {
	cell_id: Uuid;
	level: CellGrantLevel;
	principal: CellGrantPrincipalQueryInput;
	granted_by: Uuid | null;
}

/**
 * Grant a principal a level on a cell. A principal has one grant per cell: granting
 * again changes that row's `level` and `granted_by`, and keeps its `id` and `created_at`.
 *
 * @returns the row as written, which doesn't say whether it was new
 */
export const query_cell_grant_create = async (
	deps: QueryDeps,
	input: CellGrantCreateQueryInput
): Promise<CellGrantRow> => {
	const { cell_id, level, principal, granted_by } = input;
	if (principal.kind === 'actor') {
		const row = await deps.db.query_one<CellGrantRow>(
			`INSERT INTO cell_grant (cell_id, level, actor_id, granted_by)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (cell_id, actor_id) WHERE actor_id IS NOT NULL
			 DO UPDATE SET level = EXCLUDED.level, granted_by = EXCLUDED.granted_by
			 RETURNING ${columns_sql(CELL_GRANT_COLUMNS, cell_grant_expr(''))}`,
			[cell_id, level, principal.actor_id, granted_by]
		);
		return assert_row(row, 'INSERT INTO cell_grant (actor)');
	}
	const row = await deps.db.query_one<CellGrantRow>(
		`INSERT INTO cell_grant (cell_id, level, role, scope_id, granted_by)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (cell_id, role, scope_id) WHERE role IS NOT NULL
		 DO UPDATE SET level = EXCLUDED.level, granted_by = EXCLUDED.granted_by
		 RETURNING ${columns_sql(CELL_GRANT_COLUMNS, cell_grant_expr(''))}`,
		[cell_id, level, principal.role, principal.scope_id, granted_by]
	);
	return assert_row(row, 'INSERT INTO cell_grant (role)');
};

/** A grant by id, or `null` when there is none. A soft-deleted cell's grants are still found. */
export const query_cell_grant_get = async (
	deps: QueryDeps,
	grant_id: Uuid
): Promise<CellGrantRow | null> => {
	const row = await deps.db.query_one<CellGrantRow>(
		`SELECT ${columns_sql(CELL_GRANT_COLUMNS, cell_grant_expr(''))} FROM cell_grant WHERE id = $1`,
		[grant_id]
	);
	return row ?? null;
};

/**
 * Delete a grant.
 *
 * @param expected_level - deletes the grant only while it is at this level, for a caller whose decision rested on it
 * @returns the deleted row, or `null` when no row matched
 */
export const query_cell_grant_delete = async (
	deps: QueryDeps,
	grant_id: Uuid,
	expected_level?: CellGrantLevel
): Promise<CellGrantRow | null> => {
	const row = await deps.db.query_one<CellGrantRow>(
		`DELETE FROM cell_grant WHERE id = $1 AND ($2::text IS NULL OR level = $2) RETURNING ${columns_sql(CELL_GRANT_COLUMNS, cell_grant_expr(''))}`,
		[grant_id, expected_level ?? null]
	);
	return row ?? null;
};

/** A grant row with its `created_at` in microseconds, for the page cursor. */
export interface CellGrantPageRow extends CellGrantRow {
	page_micros: string;
}

/**
 * The grants on a cell, oldest first by `created_at`, then by id. A soft-deleted cell's
 * grants are still listed.
 *
 * @param options.limit - omitted, every grant
 * @param options.after - reads only the grants after this one
 */
export const query_cell_grant_list_for_cell = async (
	deps: QueryDeps,
	cell_id: Uuid,
	options?: { limit?: number; after?: ListPagePosition | null }
): Promise<Array<CellGrantPageRow>> => {
	const after = options?.after ?? null;
	return deps.db.query<CellGrantPageRow>(
		`SELECT ${columns_sql(CELL_GRANT_COLUMNS, cell_grant_expr(''))},
		   ${list_page_micros_sql('cell_grant')} AS page_micros
		 FROM cell_grant
		 WHERE cell_id = $1
		   ${after ? `AND ${list_page_key_after_sql('cell_grant.created_at', 'cell_grant.id', 3, 4, 'uuid', 'asc')}` : ''}
		 ORDER BY ${list_page_key_order_sql('cell_grant.created_at', 'cell_grant.id', 'asc')}
		 LIMIT $2`,
		[cell_id, options?.limit ?? null, ...(after ? [after.micros, after.id] : [])]
	);
};

/**
 * The grants of any level on `cell_ids` that name the caller
 * (`cell_grant_admits_caller_sql`), by cell, then oldest first. Being an admin adds none.
 * An anonymous or unrestricted caller gets none.
 */
export const query_cell_grants_for_caller_in_cells = async (
	deps: QueryDeps,
	cell_ids: ReadonlyArray<Uuid>,
	caller: CellCaller
): Promise<Array<CellGrantRow>> => {
	if (cell_ids.length === 0) {
		return [];
	}
	const [, actor_id, role_grant_roles, role_grant_scope_ids] = cell_caller_params(caller);
	return deps.db.query<CellGrantRow>(
		`WITH ${caller_role_grants_cte('$3', '$4')}
		 SELECT ${qualify_columns(CELL_GRANT_COLUMNS, 'g', cell_grant_expr('g'))} FROM cell_grant g
		 WHERE g.cell_id = ANY($1::uuid[])
		   AND ${cell_grant_admits_caller_sql('g', '$2')}
		 ORDER BY g.cell_id, g.created_at ASC, g.id ASC`,
		[cell_ids, actor_id, role_grant_roles, role_grant_scope_ids]
	);
};
