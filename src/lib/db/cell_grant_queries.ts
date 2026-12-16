/**
 * Raw queries against the `cell_grant` table.
 *
 * Resource-side ACL for cells: each row admits a principal at a `level`
 * (`viewer` | `editor`). Principal is discriminated by which columns are
 * set — `actor_id` (single actor) xor `(role, scope_id?)` (any holder
 * of a matching role_grant). Owner is implicit on `cell.created_by` and never
 * appears in this table.
 *
 * Convention: `deps: QueryDeps` first, no audit side effects, mutations
 * return the affected row (or `null` for not-found).
 *
 * `query_cell_grant_create` upserts on the relevant partial unique index so
 * re-granting the same principal updates `level` rather than producing
 * duplicate rows. The two principal shapes use different indexes:
 *
 * - Actor-shaped: `idx_cell_grant_unique_actor` on `(cell_id, actor_id)`.
 * - Role-shaped: `idx_cell_grant_unique_role_scope` on `(cell_id, role, scope_id)`
 *   with `NULLS NOT DISTINCT` so two `(role, NULL)` grants on the same cell
 *   collide.
 *
 * @module
 */

import type { QueryDeps } from './query_deps.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { CellGrantLevel } from '../auth/cell_grant_action_specs.ts';
import { assert_row } from './assert_row.ts';
import { columns_sql, iso8601_timestamp_expr, qualify_columns } from './sql_columns.ts';
import { cell_viewer_params, type CellViewer } from './cell_view_sql.ts';

/** Row shape returned by `cell_grant` SELECTs. */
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
 * The full `cell_grant` column set, named explicitly so a row read fails
 * loud on schema drift (see `CELL_COLUMNS` in `db/cell_queries.ts`). Column
 * order mirrors the Rust twin's `grant_columns(alias)` (`fuz_cell`). Keep in
 * sync with `CellGrantRow` and the `cell_grant` DDL in `db/cell_ddl.ts`.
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

/** The `cell_grant` timestamp override, by row qualifier (`''` bare, `g` for the cell-joined reads). */
const cell_grant_expr = iso8601_timestamp_expr(CELL_GRANT_COLUMNS, ['created_at']);

/**
 * Discriminated principal input for `query_cell_grant_create`. Wire
 * and query shapes are aligned — actor-shaped principals carry a
 * pre-resolved `actor_id`; pickers run `actor_search` to convert a
 * typed name to an id upstream of the handler.
 */
export type CellGrantPrincipalQueryInput =
	{ kind: 'actor'; actor_id: Uuid } | { kind: 'role'; role: string; scope_id: Uuid | null };

/** Input for `query_cell_grant_create`. */
export interface CellGrantCreateQueryInput {
	cell_id: Uuid;
	level: CellGrantLevel;
	principal: CellGrantPrincipalQueryInput;
	granted_by: Uuid | null;
}

/**
 * Insert a grant, or update the existing row's `level` + `granted_by` when
 * one already exists for the same `(cell_id, principal)` pair.
 *
 * Idempotent re-share: caller doesn't need to check existence first. The
 * UPSERT path runs even when the existing row's level matches — handlers
 * reading the row's prior state for audit ("create vs. update") must do
 * so before this call.
 *
 * @param deps - query deps
 * @param input - cell, level, principal, grantor
 * @returns the inserted-or-updated row
 * @mutates `cell_grant` - inserts or updates one row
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

/**
 * Fetch a grant by id.
 *
 * @param deps - query deps
 * @param grant_id - grant id
 * @returns the row or `null` when not found
 */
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
 * Delete a grant by id, returning the deleted row.
 *
 * With `expected_level`, only a grant still at that level is deleted — a
 * caller whose decision read the level fences the delete to the row it
 * decided on, so a level change landing in between deletes nothing.
 *
 * Returning the row lets the caller audit the principal + level after the
 * delete and (for self-revoke) recompute `still_admitted` against the
 * remaining grants on the cell without a second fetch.
 *
 * @param deps - query deps
 * @param grant_id - grant id
 * @param expected_level - when given, the level the grant must still hold
 * @returns the deleted row or `null` when no row matched
 * @mutates `cell_grant` - deletes one row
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

/**
 * List all grants on a cell, oldest first.
 *
 * Used by `cell_grant_list` (RPC) and by handlers that need grants
 * alongside the cell row for the authorize predicate.
 *
 * @param deps - query deps
 * @param cell_id - cell id
 * @returns matching rows
 */
export const query_cell_grant_list_for_cell = async (
	deps: QueryDeps,
	cell_id: Uuid
): Promise<Array<CellGrantRow>> =>
	deps.db.query<CellGrantRow>(
		`SELECT ${columns_sql(CELL_GRANT_COLUMNS, cell_grant_expr(''))} FROM cell_grant
		 WHERE cell_id = $1
		 ORDER BY cell_grant.created_at ASC, cell_grant.id ASC`,
		[cell_id]
	);

/**
 * List all grants across a set of cells, ordered by cell then creation.
 * Used by the strict relation-read filter to test `can_view_cell` per
 * target in memory — the caller groups the flat result by `cell_id`.
 * Returns **every** grant on each cell (not caller-filtered), because
 * `can_view_cell` needs the full grant list to decide admission.
 *
 * @param deps - query deps
 * @param cell_ids - cells to fetch grants for (duplicates are harmless)
 * @returns matching grant rows (group by `cell_id` caller-side)
 */
export const query_cell_grant_list_for_cells = async (
	deps: QueryDeps,
	cell_ids: ReadonlyArray<Uuid>
): Promise<Array<CellGrantRow>> => {
	if (cell_ids.length === 0) return [];
	return deps.db.query<CellGrantRow>(
		`SELECT ${columns_sql(CELL_GRANT_COLUMNS, cell_grant_expr(''))} FROM cell_grant
		 WHERE cell_id = ANY($1::uuid[])
		 ORDER BY cell_grant.cell_id, cell_grant.created_at ASC, cell_grant.id ASC`,
		[cell_ids]
	);
};

/**
 * Load grants that admit the caller (by actor or role-scoped role_grants) across
 * multiple cells. Used to enrich `cell_list` responses with context about what
 * granted access. Returns grants for the given cells that match the caller's
 * identity or role_grant set.
 *
 * @param deps - query deps
 * @param cell_ids - cells to fetch grants for
 * @param viewer - the caller, as `cell_list` bound its visibility predicate; its admin flag is not consulted
 * @returns the grants on `cell_ids` that admit the caller, by cell then oldest
 * first; `cell_list` returns them as-is in `cell_grants`, filtering nothing, so a
 * grant matched here that doesn't admit the caller reaches the wire
 * @throws {Error} when the viewer's role-grant arrays aren't parallel
 */
export const query_cell_grants_for_caller_in_cells = async (
	deps: QueryDeps,
	cell_ids: ReadonlyArray<Uuid>,
	viewer: CellViewer
): Promise<Array<CellGrantRow>> => {
	if (cell_ids.length === 0) {
		return [];
	}
	const [, actor_id, role_grant_roles, role_grant_scope_ids] = cell_viewer_params(viewer);
	return deps.db.query<CellGrantRow>(
		`SELECT ${qualify_columns(CELL_GRANT_COLUMNS, 'g', cell_grant_expr('g'))} FROM cell_grant g
		 WHERE g.cell_id = ANY($1::uuid[])
		   AND (
		     g.actor_id = $2
		     OR EXISTS (
		       SELECT 1
		       FROM unnest($3::text[], $4::uuid[]) AS p(role, scope_id)
		       WHERE g.role = p.role
		         AND (g.scope_id IS NULL OR g.scope_id IS NOT DISTINCT FROM p.scope_id)
		     )
		   )
		 ORDER BY g.cell_id, g.created_at ASC, g.id ASC`,
		[cell_ids, actor_id, role_grant_roles, role_grant_scope_ids]
	);
};
