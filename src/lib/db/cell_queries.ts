/**
 * Raw queries against the `cell` table.
 *
 * Convention: `deps: QueryDeps` first, no audit side effects, mutations
 * return the affected row (or `null` for not-found).
 *
 * `cell.refs` is derived from `data` on every create and update via
 * `derive_cell_refs` (depth-first walk for string values that are exactly a
 * fact hash). Callers never pass `refs` directly — the column is a derived
 * projection of `data`, what fact serving admits a read through and what
 * cell ref admission (`auth/cell_ref_admission.ts`) gates on a write.
 *
 * Soft delete via `deleted_at`. All `get` / `list` queries exclude
 * tombstones by default; `include_deleted: true` opts in for admin /
 * audit views.
 *
 * `path` uniqueness is global, enforced by `idx_cell_path_unique` (partial
 * on active rows). Path reuse after soft delete falls out of the partial
 * index — queries do not need special handling.
 *
 * @module
 */

import type { QueryDeps } from './query_deps.ts';
import { prepared_sql } from './db.ts';
import type { Json } from '@fuzdev/fuz_util/json.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { is_fact_hash, type FactHash } from '@fuzdev/fuz_util/hash_schemas.ts';
import { assert_row } from './assert_row.ts';
import { iso8601_timestamp_expr, qualify_columns } from './sql_columns.ts';
import {
	list_page_key_after_sql,
	list_page_key_micros_sql,
	list_page_key_order_sql,
	type ListPageDirection,
	type ListPagePosition
} from './list_page.ts';
import {
	can_view_cell_sql,
	caller_role_grants_cte,
	cell_access_sql,
	cell_shared_with_caller_sql,
	cell_viewer_from_auth,
	cell_viewer_params,
	type CellAccess,
	type CellViewer,
	type CellViewerSqlParams
} from './cell_access_sql.ts';

import type { CellData } from '../auth/cell_data_schema.ts';
import type { RequestContext } from '../auth/request_context.ts';
import type { CellVisibility } from '../auth/cell_action_specs.ts';

/**
 * Row shape returned by `cell` SELECTs. `data` is typed as `CellData` —
 * the storage layer trusts the wire validation; the row is what was
 * written, and the wire validates `CellData` on every write.
 *
 * Parent↔child membership and named relations live in the `cell_item` /
 * `cell_field` sibling tables (see `db/cell_item_queries.ts` /
 * `db/cell_field_queries.ts`). The cell row carries identity + content only.
 *
 * `grant_count` is a derived projection (correlated subquery against
 * `cell_grant` keyed by `cell_id`, served by `idx_cell_grant_cell`) —
 * not a table column. New cells naturally land at 0.
 */
export interface CellRow {
	id: Uuid;
	data: CellData;
	kind: string | null;
	visibility: CellVisibility;
	path: string | null;
	refs: Array<FactHash> | null;
	parent_id: Uuid | null;
	root_id: Uuid | null;
	/** The content version — `0` at birth, `+ 1` per applied content write. */
	revision: number;
	created_at: string;
	updated_at: string | null;
	deleted_at: string | null;
	created_by: Uuid | null;
	updated_by: Uuid | null;
	grant_count: number;
}

/**
 * The full `cell` column set, named explicitly so a row read fails loud on
 * schema drift — a `SELECT *` silently omits a dropped column and the
 * `deleted_at IS NULL`-shaped predicates on the hydrated row then misread
 * `undefined` (see `ACCOUNT_COLUMNS` in `auth/account_queries.ts` for the
 * outage class). Column order mirrors the Rust twin's `cell_columns(alias)`
 * (`fuz_cell`), which decodes the same projection positionally. The derived
 * `grant_count` is not a column — `cell_row_projection` appends it. Keep
 * in sync with `CellRow` and the `cell` DDL in `db/cell_ddl.ts`.
 */
export const CELL_COLUMNS = [
	'id',
	'data',
	'kind',
	'visibility',
	'path',
	'refs',
	'parent_id',
	'root_id',
	'revision',
	'created_at',
	'updated_at',
	'deleted_at',
	'created_by',
	'updated_by'
] as const satisfies ReadonlyArray<Exclude<keyof CellRow, 'grant_count'>>;

/** The `cell` timestamp override, by row qualifier — the one `cell_row_projection` is given. */
const cell_expr = iso8601_timestamp_expr(CELL_COLUMNS, ['created_at', 'updated_at', 'deleted_at']);

/**
 * The full `CellRow` projection — `CELL_COLUMNS` qualified by `alias` plus
 * the derived `grant_count` (a correlated subquery against `cell_grant`,
 * served by `idx_cell_grant_cell`) — used by every cell-row SELECT /
 * RETURNING. `alias` is the row qualifier: the table name (`'cell'`) for
 * single-table reads + `RETURNING`, the query alias (`'c'`) for
 * `query_cell_list`. Twin of `fuz_cell`'s `cell_columns(alias)`.
 *
 * `::int` narrows the count from `bigint` so the JS row hydrates a `number`
 * rather than a bigint primitive — counts on a single cell are trivially
 * within int32.
 *
 * Exported for consumers writing their own cell-row reads: `CELL_COLUMNS`
 * alone hydrates a row without `grant_count`, which typechecks as a
 * `CellRow` but fails at `to_cell_json` — this is the projection that
 * actually produces one.
 */
export const cell_row_projection = (alias: string): string =>
	`${qualify_columns(CELL_COLUMNS, alias, cell_expr(alias))}, (SELECT COUNT(*)::int FROM cell_grant WHERE cell_id = ${alias}.id) AS grant_count`;

/**
 * Input for `query_cell_create`. `refs` is derived from `data`. `kind` is
 * the write-once capability axis (`cell.kind` column) — set here at INSERT
 * and absent from `CellUpdatePatch`, so it can never change post-create.
 * `parent_id` / `root_id` are the directory-tree columns the handler derives
 * (parent containment, governing root) — likewise write-once, never on
 * `CellUpdatePatch`. A cell is born at `revision` `0`.
 */
export interface CellCreateQueryInput {
	data: Json;
	kind?: string | null;
	visibility?: CellVisibility;
	path?: string | null;
	parent_id?: Uuid | null;
	root_id?: Uuid | null;
	created_by?: Uuid | null;
}

/**
 * Patch for `query_cell_update`. Fields left `undefined` are unchanged;
 * `path` may be explicitly set to `null` to clear. `refs` is re-derived
 * from `data` whenever `data` is updated.
 */
export interface CellUpdatePatch {
	data?: Json;
	visibility?: CellVisibility;
	path?: string | null;
	updated_by?: Uuid | null;
}

/** Common pagination + tombstone-visibility options for list queries. */
export interface CellListOptions {
	limit?: number;
	offset?: number;
	include_deleted?: boolean;
}

/**
 * Insert a cell row, deriving `refs` from `data`, at `revision` `0`.
 *
 * `updated_by` is left NULL on insert — same convention as `updated_at`
 * (NULL until first update). The "last modifier" stamp is meaningful only
 * after a real edit; copying the creator's id into `updated_by` at create
 * time would make a no-op update by a different actor look authored by
 * the creator.
 *
 * @param deps - query deps
 * @param input - data, optional visibility, path, and ownership
 * @returns the inserted row
 * @mutates `cell` - inserts one row
 */
export const query_cell_create = async (
	deps: QueryDeps,
	input: CellCreateQueryInput
): Promise<CellRow> => {
	const refs = derive_cell_refs(input.data);
	const row = await deps.db.query_one<CellRow>(
		`INSERT INTO cell
		   (data, kind, visibility, path, refs, parent_id, root_id, created_by)
		 VALUES ($1::jsonb, $2, COALESCE($3::cell_visibility, 'private'::cell_visibility), $4, $5::text[], $6, $7, $8)
		 RETURNING ${cell_row_projection('cell')}`,
		[
			JSON.stringify(input.data),
			input.kind ?? null,
			input.visibility ?? null,
			input.path ?? null,
			refs,
			input.parent_id ?? null,
			input.root_id ?? null,
			input.created_by ?? null
		]
	);
	return assert_row(row, 'INSERT INTO cell');
};

/**
 * Fetch a cell by id. Excludes soft-deleted rows by default.
 *
 * @param deps - query deps
 * @param id - cell id
 * @param options - `include_deleted: true` returns tombstones
 * @returns the row or `null` when not found (or soft-deleted and not requested)
 */
export const query_cell_get = async (
	deps: QueryDeps,
	id: Uuid,
	options?: { include_deleted?: boolean }
): Promise<CellRow | null> => {
	const include_deleted = options?.include_deleted === true;
	const row = await deps.db.query_one<CellRow>(
		`SELECT ${cell_row_projection('cell')}
		 FROM cell
		 WHERE id = $1
		   AND ($2::bool OR deleted_at IS NULL)`,
		[id, include_deleted]
	);
	return row ?? null;
};

/** Where the one read binds the caller, after the cell id at `$1`. */
const FOR_VIEWER_PARAMS: CellViewerSqlParams = { is_admin: '$2', actor_id: '$3' };

/** The one read's role-grants CTE, which both of its statements open with. */
const CELL_FOR_VIEWER_CTE = `WITH ${caller_role_grants_cte('$4', '$5')}`;

/** The caller's level (`access`), the column both statements select. */
const CELL_FOR_VIEWER_ACCESS = `${cell_access_sql('c', FOR_VIEWER_PARAMS)} AS access`;

/**
 * The one read's source and filter, shared by both statements, so the level
 * and the live-row rule can't differ between them.
 */
const CELL_FOR_VIEWER_TAIL = `
		 FROM cell c
		 WHERE c.id = $1 AND c.deleted_at IS NULL`;

/** `query_cell_for_viewer`'s statement: the row and the caller's level. */
const CELL_FOR_VIEWER_SQL = prepared_sql(`${CELL_FOR_VIEWER_CTE}
		 SELECT ${cell_row_projection('c')},
		   ${CELL_FOR_VIEWER_ACCESS}${CELL_FOR_VIEWER_TAIL}`);

/** `query_cell_access_for_viewer`'s statement: the caller's level alone. */
const CELL_ACCESS_FOR_VIEWER_SQL = prepared_sql(`${CELL_FOR_VIEWER_CTE}
		 SELECT ${CELL_FOR_VIEWER_ACCESS}${CELL_FOR_VIEWER_TAIL}`);

/** The row `CELL_FOR_VIEWER_SQL` answers. */
type CellForViewerRow = CellRow & { access: CellAccess };

/** The one read's bind values for `auth` and the cell `id`, `$1` through `$5`. */
const cell_for_viewer_params = (
	auth: RequestContext | null,
	id: Uuid
): [Uuid, ...ReturnType<typeof cell_viewer_params>] => [
	id,
	...cell_viewer_params(cell_viewer_from_auth(auth))
];

/**
 * Fetch a live cell by id with the caller's `CellAccess` on it
 * (`cell_access_sql`), in one statement — the one read every cell gate
 * decides on.
 *
 * `null` for a missing or soft-deleted id; a cell the caller can't view
 * answers its row at `'none'`, and the caller masks it as the miss, so each
 * costs this one query. The caller is a request context, never a bare
 * viewer (`cell_viewer_from_auth`), so a gate can't read as the unrestricted
 * viewer, which would be the manager of everything. A caller other than the
 * requester (a context read afresh) passes its own context.
 *
 * Under a row lock, read the level with this as a second statement after the
 * lock, never as a column of the locking `SELECT`: at READ COMMITTED a lock
 * that waited re-reads only the row it locked, while a subquery on
 * `cell_grant` keeps the statement's first snapshot, so a grant revoked during
 * the wait would still admit.
 *
 * @param deps - query deps
 * @param auth - the caller's request context, or `null` for an unauthenticated one
 * @param id - cell id
 * @returns the row and the caller's level on it, or `null` when no live cell has the id
 */
export const query_cell_for_viewer = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	id: Uuid
): Promise<{ cell: CellRow; access: CellAccess } | null> => {
	const params = cell_for_viewer_params(auth, id);
	const row = await deps.db.query_one<CellForViewerRow>(CELL_FOR_VIEWER_SQL, params);
	if (!row) return null;
	const { access, ...cell } = row;
	return { cell, access };
};

/**
 * The caller's `CellAccess` on a live cell, without the row:
 * `query_cell_for_viewer`'s statement projecting the level alone, for a
 * decision that already holds the row or needs none of it (the level read
 * again after a row lock, the grant revoke's `still_admitted`), so it doesn't
 * fetch `data`, which can reach the cell's size limit.
 *
 * `null` for a missing or soft-deleted id, `'none'` for a cell the caller
 * can't view, as `query_cell_for_viewer` answers. The rule about a row lock
 * there holds here: run this as its own statement after the lock.
 *
 * @param deps - query deps
 * @param auth - the caller's request context, or `null` for an unauthenticated one
 * @param id - cell id
 * @returns the caller's level on the cell, or `null` when no live cell has the id
 */
export const query_cell_access_for_viewer = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	id: Uuid
): Promise<CellAccess | null> => {
	const params = cell_for_viewer_params(auth, id);
	const row = await deps.db.query_one<{ access: CellAccess }>(CELL_ACCESS_FOR_VIEWER_SQL, params);
	return row ? row.access : null;
};

/**
 * The subset of `ids` the caller may view, in one query through the view
 * rule's one SQL form (`can_view_cell_sql`), reading no payload: what a
 * relation read filters its far ends by, so an editor of a public parent
 * can't enumerate private children by id, nor a public cell leak the
 * existence of private linked cells.
 *
 * Soft-deleted cells and ids with no cell are absent (not viewable).
 *
 * @param deps - query deps
 * @param auth - the caller's request context, or `null` for an unauthenticated one
 * @param ids - candidate cell ids (duplicates are harmless)
 * @returns the ids the caller may view
 */
export const query_cell_visible_ids = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	ids: ReadonlyArray<Uuid>
): Promise<Set<Uuid>> => {
	if (ids.length === 0) return new Set();
	const rows = await deps.db.query<{ id: Uuid }>(
		`WITH ${caller_role_grants_cte('$4', '$5')}
		 SELECT c.id FROM cell c
		 WHERE c.id = ANY($1::uuid[]) AND c.deleted_at IS NULL
		   AND ${can_view_cell_sql('c', { is_admin: '$2', actor_id: '$3' })}`,
		[[...new Set(ids)], ...cell_viewer_params(cell_viewer_from_auth(auth))]
	);
	return new Set(rows.map((r) => r.id));
};

/**
 * Whether a live (not soft-deleted) cell of `kind` has this id — what a
 * cell-backed scope kind's `exists` reads (`create_cell_scope_kind`). Twin of
 * the Rust `fuz_cell::cell_queries::query_cell_live_of_kind`.
 *
 * @param deps - query deps
 * @param id - cell id
 * @param kind - the `cell.kind` it must have
 * @returns whether such a cell exists
 */
export const query_cell_live_of_kind = async (
	deps: QueryDeps,
	id: Uuid,
	kind: string
): Promise<boolean> => {
	const row = await deps.db.query_one<{ id: Uuid }>(
		`SELECT id FROM cell WHERE id = $1 AND kind = $2 AND deleted_at IS NULL`,
		[id, kind]
	);
	return row !== undefined;
};

/**
 * The id of the live cell at `path`, reading nothing else: what `cell_get`
 * resolves a path to before its gated read, so a path lookup doesn't load
 * the row twice. Excludes soft-deleted rows, as `query_cell_get_by_path` does;
 * the global partial unique index on `path WHERE deleted_at IS NULL`
 * guarantees at most one result. Twin of the Rust
 * `fuz_cell::cell_queries::query_cell_id_by_path`.
 *
 * @param deps - query deps
 * @param path - the named lookup alias (e.g. `/map/main`)
 * @returns the cell's id, or `null` when no live cell has the path
 */
export const query_cell_id_by_path = async (
	deps: QueryDeps,
	path: string
): Promise<Uuid | null> => {
	const row = await deps.db.query_one<{ id: Uuid }>(
		`SELECT id FROM cell WHERE path = $1 AND deleted_at IS NULL`,
		[path]
	);
	return row?.id ?? null;
};

/**
 * Fetch a cell by `path`. Excludes soft-deleted rows; the global partial
 * unique index on `path WHERE deleted_at IS NULL` guarantees at most one
 * result.
 *
 * @param deps - query deps
 * @param path - the named lookup alias (e.g. `/map/main`)
 * @returns the row or `null` when not found
 */
export const query_cell_get_by_path = async (
	deps: QueryDeps,
	path: string
): Promise<CellRow | null> => {
	const row = await deps.db.query_one<CellRow>(
		`SELECT ${cell_row_projection('cell')}
		 FROM cell
		 WHERE path = $1 AND deleted_at IS NULL`,
		[path]
	);
	return row ?? null;
};

/**
 * Bulk-load active cell rows by id, **no visibility filter applied** — the
 * full rows, for a caller that returns them. A caller that copies them reads
 * `query_cell_load_many_within`.
 * Soft-deleted rows are excluded so relations to tombstones never surface.
 *
 * @param deps - query deps
 * @param ids - cell ids to load (duplicates are harmless)
 * @returns active rows in arbitrary order (caller indexes by `id`)
 */
export const query_cell_load_many = async (
	deps: QueryDeps,
	ids: ReadonlyArray<Uuid>
): Promise<Array<CellRow>> => {
	if (ids.length === 0) return [];
	return deps.db.query<CellRow>(
		`SELECT ${cell_row_projection('cell')}
		 FROM cell
		 WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
		[ids]
	);
};

/**
 * The bytes of `data` as jsonb text — what `query_cell_load_many_within`
 * weighs, for a value not stored yet. Asked of the database so both spines
 * measure alike. It can exceed the JSON the value arrived as: jsonb text
 * spaces its separators and writes a number out in full.
 *
 * @param deps - query deps
 * @param data - the value to weigh
 * @returns the size in bytes
 */
export const query_cell_data_bytes = async (deps: QueryDeps, data: Json): Promise<number> =>
	assert_row(
		await deps.db.query_one<{ bytes: number }>(`SELECT octet_length($1::jsonb::text) AS bytes`, [
			JSON.stringify(data)
		]),
		'weigh cell data'
	).bytes;

/**
 * Bulk-load the active cells among `ids` that `viewer` may view, refusing a
 * set too large to copy.
 *
 * Each occurrence in `ids` counts, so a cell named twice weighs twice — what a
 * copy of every slot would write. The weight is the `data` in bytes of jsonb
 * text. One statement checks the view, weighs, and loads, so no row is loaded
 * past the bound and none can grow or turn private between the steps.
 * Soft-deleted rows, ids with no row, and cells the viewer can't view are
 * absent and weigh nothing.
 *
 * @param deps - query deps
 * @param viewer - who is reading; `CELL_VIEWER_UNRESTRICTED` filters nothing
 * @param ids - cell ids to load, one per copy
 * @param data_bytes_max - the most the copies' `data` may total
 * @returns active rows in arbitrary order (caller indexes by `id`), or `null` past the bound
 */
export const query_cell_load_many_within = async (
	deps: QueryDeps,
	viewer: CellViewer,
	ids: ReadonlyArray<Uuid>,
	data_bytes_max: number
): Promise<Array<CellRow> | null> => {
	if (ids.length === 0) return [];
	// `weight` is always one row, so a refusal and an empty set stay apart:
	// both answer a single row with no cell, and `within` tells them apart.
	const rows = await deps.db.query<
		(CellRow | (Omit<CellRow, 'id'> & { id: null })) & { within: boolean }
	>(
		`WITH ${caller_role_grants_cte('$5', '$6')}, slot AS (
		   SELECT id, COUNT(*) AS n FROM unnest($1::uuid[]) AS s(id) GROUP BY id
		 ), visible AS (
		   SELECT c.id, octet_length(c.data::text)::bigint * slot.n AS bytes
		   FROM slot JOIN cell c ON c.id = slot.id
		   WHERE c.deleted_at IS NULL AND ${can_view_cell_sql('c', { is_admin: '$3', actor_id: '$4' })}
		 ), weight AS (
		   SELECT COALESCE(SUM(bytes), 0) <= $2::bigint AS within FROM visible
		 )
		 SELECT ${cell_row_projection('cell')}, weight.within
		 FROM weight
		 LEFT JOIN visible ON weight.within
		 LEFT JOIN cell ON cell.id = visible.id`,
		[ids, data_bytes_max, ...cell_viewer_params(viewer)]
	);
	if (!rows[0]?.within) return null;
	const cells: Array<CellRow> = [];
	for (const { within: _, ...cell } of rows) {
		if (cell.id !== null) cells.push(cell);
	}
	return cells;
};

/**
 * Lock a live cell's row for a content write or a `cell_delete`, and read it under the lock.
 * The lock is `FOR NO KEY UPDATE`, the strength of the write's own `UPDATE`,
 * so two content writes to one cell take turns, and the relation rows the
 * write inserts (whose foreign keys share-lock their endpoints) never wait on
 * it. The first lock a content write takes on the cell row; `cell_delete`
 * takes it after its scope lock and before a scope's teardown.
 *
 * @param deps - query deps (in the write's transaction)
 * @param id - cell id
 * @returns the row as locked, or `null` when no live row matched
 * @mutates `cell` - row-locks one row until the transaction ends
 */
export const query_cell_lock_for_write = async (
	deps: QueryDeps,
	id: Uuid
): Promise<CellRow | null> => {
	const row = await deps.db.query_one<CellRow>(
		`SELECT ${cell_row_projection('cell')} FROM cell
		 WHERE id = $1 AND deleted_at IS NULL
		 FOR NO KEY UPDATE`,
		[id]
	);
	return row ?? null;
};

/**
 * Lock a live cell's row for a grant change (`cell_grant_create`,
 * `cell_grant_revoke`), and read the two columns the change decides on.
 * The lock is `FOR SHARE`, the weakest that conflicts with a content write's
 * `FOR NO KEY UPDATE` (`query_cell_lock_for_write`), so a grant change and a
 * content write to one cell take turns: a write that read its level before the
 * change commits first, and one that locks after it reads the changed level.
 * Two grant changes share it. Read the caller's level as a second statement
 * after it (`query_cell_access_for_viewer`).
 *
 * @param deps - query deps (in the grant change's transaction)
 * @param id - cell id
 * @returns the row's `id` and `created_by` as locked, or `null` when no live row matched
 * @mutates `cell` - share-locks one row until the transaction ends
 */
export const query_cell_lock_for_grant = async (
	deps: QueryDeps,
	id: Uuid
): Promise<Pick<CellRow, 'id' | 'created_by'> | null> => {
	const row = await deps.db.query_one<Pick<CellRow, 'id' | 'created_by'>>(
		`SELECT id, created_by FROM cell
		 WHERE id = $1 AND deleted_at IS NULL
		 FOR SHARE`,
		[id]
	);
	return row ?? null;
};

/**
 * Update a cell. Fields left `undefined` in the patch keep their existing
 * value; explicit `null` writes `NULL`. `refs` is re-derived from `data`
 * whenever the patch updates `data`. `updated_at` is bumped to `NOW()`
 * on every successful update.
 *
 * A patch carrying `data` or `path` is a content write: `revision` moves on
 * by one in the same statement.
 * A patch of `visibility` (or `updated_by`) alone is not — it moves no
 * revision.
 *
 * @param deps - query deps
 * @param id - cell id
 * @param patch - subset of mutable fields
 * @returns the updated row, or `null` when no row matched (already deleted or
 *   never existed)
 * @mutates `cell` - updates one row
 */
export const query_cell_update = async (
	deps: QueryDeps,
	id: Uuid,
	patch: CellUpdatePatch
): Promise<CellRow | null> => {
	const data_provided = patch.data !== undefined;
	const refs = data_provided ? derive_cell_refs(patch.data as Json) : null;
	const visibility_provided = patch.visibility !== undefined;
	const path_provided = patch.path !== undefined;
	const row = await deps.db.query_one<CellRow>(
		`UPDATE cell SET
		   data       = CASE WHEN $2::bool THEN $3::jsonb ELSE data END,
		   refs       = CASE WHEN $2::bool THEN $4::text[] ELSE refs END,
		   path       = CASE WHEN $5::bool THEN $6 ELSE path END,
		   updated_by = CASE WHEN $7::bool THEN $8 ELSE updated_by END,
		   visibility = CASE WHEN $9::bool THEN $10::cell_visibility ELSE visibility END,
		   revision   = CASE WHEN $11::bool THEN revision + 1 ELSE revision END,
		   updated_at = NOW()
		 WHERE id = $1 AND deleted_at IS NULL
		 RETURNING ${cell_row_projection('cell')}`,
		[
			id,
			data_provided,
			data_provided ? JSON.stringify(patch.data) : null,
			refs,
			path_provided,
			patch.path ?? null,
			patch.updated_by !== undefined,
			patch.updated_by ?? null,
			visibility_provided,
			patch.visibility ?? null,
			data_provided || path_provided
		]
	);
	return row ?? null;
};

/**
 * Move a cell's `revision` on by one — a content write made through another
 * table (a field set or deleted on it, an item inserted, moved or deleted
 * under it). Leaves `updated_by` and `updated_at`: the cell's own columns
 * didn't change. The callers hold the row lock already
 * (`query_cell_lock_for_write`).
 *
 * @param deps - query deps
 * @param id - the cell whose content the write changed
 * @returns the row as written, or `null` when no live row matched
 * @mutates `cell` - moves `revision` on one row
 */
export const query_cell_bump_revision = async (
	deps: QueryDeps,
	id: Uuid
): Promise<CellRow | null> => {
	const row = await deps.db.query_one<CellRow>(
		`UPDATE cell SET revision = revision + 1
		 WHERE id = $1 AND deleted_at IS NULL
		 RETURNING ${cell_row_projection('cell')}`,
		[id]
	);
	return row ?? null;
};

/**
 * Soft-delete a cell. Sets `deleted_at = NOW()`, `updated_at = NOW()`,
 * and `updated_by = options.deleted_by` (or `NULL`). No-op when the row
 * is already deleted.
 *
 * Takes no scope lock and tears no scope down. A caller deleting a cell that
 * may be a role-grant scope (`create_cell_scope_kind`) takes
 * `query_scope_lock_exclusive` first, holding no row, then locks the cell's
 * row (`query_cell_lock_for_write`), and only then ends the scope's grants and
 * offers (`query_role_grant_revoke_for_scope`), as the `cell_delete` action
 * does for a cell of a registered scope kind: a content write holds the row
 * and takes its role grants last, so grants first and the row after would
 * deadlock with it. Not recursive: a descendant stays live.
 *
 * @param deps - query deps
 * @param id - cell id
 * @param options - `deleted_by` records who triggered the delete
 * @returns `true` when a row was soft-deleted, `false` when no active row matched
 * @mutates `cell` - sets `deleted_at` on one row
 */
export const query_cell_delete = async (
	deps: QueryDeps,
	id: Uuid,
	options?: { deleted_by?: Uuid | null }
): Promise<boolean> => {
	const row = await deps.db.query_one<{ id: Uuid }>(
		`UPDATE cell
		 SET deleted_at = NOW(),
		     updated_at = NOW(),
		     updated_by = $2
		 WHERE id = $1 AND deleted_at IS NULL
		 RETURNING id`,
		[id, options?.deleted_by ?? null]
	);
	return row !== undefined;
};

/**
 * List active cells with the given `kind`, newest first (ties by `id`). Uses the
 * `idx_cell_kind` index (`cell.kind = ?`).
 *
 * @param deps - query deps
 * @param kind - `cell.kind` value to match (e.g. `'collection'`, `'entry'`)
 * @param options - pagination
 * @returns matching active rows
 */
export const query_cell_list_by_kind = async (
	deps: QueryDeps,
	kind: string,
	options?: Pick<CellListOptions, 'limit' | 'offset'>
): Promise<Array<CellRow>> =>
	deps.db.query<CellRow>(
		`SELECT ${cell_row_projection('cell')}
		 FROM cell
		 WHERE kind = $1
		   AND deleted_at IS NULL
		 ORDER BY cell.created_at DESC, cell.id DESC
		 LIMIT $2 OFFSET $3`,
		[kind, options?.limit ?? null, options?.offset ?? 0]
	);

/**
 * The tag a `cell_list` cursor names (`db/list_page.ts`): `cell_`, then the
 * field's initial, `c` (`created_at`) or `u` (`updated_at`), then the
 * direction's, `d` or `a` — `cell_cd`, `cell_ca`, `cell_ud`, `cell_ua`. A
 * cursor minted under one order is refused under another. Twin of the Rust
 * `cell_list_order_tag`.
 *
 * @param order_by - the sort field
 * @param order_direction - the sort direction
 * @returns the cursor tag
 */
export const cell_list_order_tag = (
	order_by: CellListOrderBy,
	order_direction: ListPageDirection
): string =>
	`cell_${order_by === 'updated_at' ? 'u' : 'c'}${order_direction === 'asc' ? 'a' : 'd'}`;

/**
 * A `cell_list` sort key's SQL over the cell alias `c`: `created_at`, or for
 * `updated_at` the cell's last edit, its creation until a first one —
 * `COALESCE(updated_at, created_at)`, never null, so it holds a keyset
 * position and a new cell sorts where its creation puts it. Twin of the Rust
 * `CellListOrderBy::key_sql`.
 */
const cell_list_key_sql = (order_by: CellListOrderBy): string =>
	order_by === 'updated_at' ? 'COALESCE(c.updated_at, c.created_at)' : 'c.created_at';

/**
 * Filterable list query for the generic `cell_list` RPC: one keyset page
 * (`db/list_page.ts`) of the cells the caller may view, each with the
 * caller's level on it (`access`) and its page position (`page_micros`).
 *
 * Takes a flat filter shape (single optional clause per dimension; the
 * `cell_list` API explicitly does NOT support OR'd alternatives within a
 * dimension — keep it simple) plus an optional viewer-aware visibility
 * predicate.
 *
 * The visibility predicate is the view rule (`can_view_cell_sql`):
 *
 * ```
 * (is_admin
 *  OR (actor_id IS NOT NULL AND created_by = actor_id)
 *  OR cell.visibility = 'public'
 *  OR (actor_id IS NOT NULL AND <grant admits caller>))
 * ```
 *
 * where `is_admin` and `actor_id` are the viewer's bind values
 * (`cell_viewer_params`): an `unrestricted` viewer binds `is_admin`, an
 * `anonymous` one no actor.
 *
 * The grants branch is a SQL `EXISTS`
 * over `cell_grant`, parameterized by the caller's `actor_id` and the
 * parallel `(role[], scope_id[])` arrays `cell_viewer_params` unzips from
 * the viewer's role grants. The
 * caller's role_grants are materialized once via a `caller_role_grants`
 * CTE so the role-grant `unnest` isn't re-scanned per outer row. Empty
 * role_grant arrays are fine: the CTE yields zero rows, the inner EXISTS
 * returns false, and the actor-grant branch still fires for actor-shaped
 * grants.
 *
 * `shared_with_caller_only: true` (`shared_with: 'me'` at the wire layer)
 * swaps the visibility predicate for `cell_shared_with_caller_sql`: cells
 * another actor owns that a grant of any level admits the caller to. It does
 * NOT bypass for admin: an admin asking "what's shared with me" wants their
 * own grant footprint, not every cell. Both shapes scan `cell`.
 *
 * Rows come in the order's key (`created_at`, or
 * `COALESCE(updated_at, created_at)`) then `id`, both in the order's
 * direction, after `params.after` when given, so a page boundary between
 * equal timestamps is stable and a row added between two fetches doesn't
 * shift the next page. Reads `params.limit` rows: a caller building a page
 * reads one past it (`to_list_page`).
 *
 * Soft-deleted rows are excluded by default; opt-in via `include_deleted`.
 *
 * @param deps - query deps
 * @param params - filter + visibility + order + position
 * @returns matching rows in the page's order, each with `access` and `page_micros`
 */
export const query_cell_list = async (
	deps: QueryDeps,
	params: CellListParams
): Promise<Array<CellListRow>> => {
	const order_by = params.order_by ?? 'created_at';
	const order_direction = params.order_direction ?? 'desc';
	const shared_with_caller_only = params.shared_with_caller_only === true;

	// Column references and `$N::type` placeholders are interpolated; user
	// values flow exclusively through the parameterized array below.
	//
	// `starts_with(path, $5)` is used instead of `LIKE $5 || '%'` so caller-
	// supplied wildcards (`%`, `_`, `\`) match literally — Postgres 11+ has
	// the function and pglite/PG 16 supports it.
	//
	// Two SQL shapes share the same positional layout, the viewer at
	// `$6`–`$9` (`cell_viewer_params`, whose role-grant arrays are unzipped
	// from pairs, so `unnest` never null-pads one into an any-scope grant),
	// and the position after, when given, at `$15`–`$16`:
	//
	// - `shared_with_caller_only: false` — the visibility predicate
	//   (admin / public / owner / grant-admits).
	// - `shared_with_caller_only: true` — the caller's grant footprint
	//   (`cell_shared_with_caller_sql`).
	const { after } = params;
	const sql = (shared_with_caller_only ? build_shared_with_sql : build_general_sql)(
		order_by,
		order_direction,
		after != null
	);

	return deps.db.query<CellListRow>(sql, [
		params.include_deleted === true,
		params.kind ?? null,
		params.ref ?? null,
		params.created_by ?? null,
		params.path_prefix ?? null,
		...cell_viewer_params(params.viewer),
		params.limit ?? null,
		// an empty list names no cell (matches nothing), as on the Rust spine
		params.ids ?? null,
		params.visibility ?? null,
		params.root_id ?? null,
		params.parent_id ?? null,
		...(after != null ? [after.micros, after.id] : [])
	]);
};

/**
 * The caller's `(role, scope_id)` role_grant pairs, materialized once per
 * query so the role-grant predicate doesn't re-scan `unnest()` per outer row.
 * Shared by both SQL shapes.
 */
const CALLER_ROLE_GRANTS_CTE = `WITH ${caller_role_grants_cte('$8', '$9')}`;

/** Where `query_cell_list` binds the viewer for the level it projects. */
const LIST_VIEWER_PARAMS: CellViewerSqlParams = { is_admin: '$6', actor_id: '$7' };

/**
 * A `cell_list` shape's projection: the row, the caller's level on it
 * (`access`), and its position under the order's key (`page_micros`).
 */
const list_projection = (order_by: CellListOrderBy): string =>
	`${cell_row_projection('c')}, ${cell_access_sql('c', LIST_VIEWER_PARAMS)} AS access, ${list_page_key_micros_sql(cell_list_key_sql(order_by))} AS page_micros`;

/** A `cell_list` shape's tail: the position after, when given, then the order and the limit. */
const list_tail = (
	order_by: CellListOrderBy,
	order_direction: ListPageDirection,
	has_after: boolean
): string => {
	const key = cell_list_key_sql(order_by);
	const after = has_after
		? `\n\t   AND ${list_page_key_after_sql(key, 'c.id', 15, 16, 'uuid', order_direction)}`
		: '';
	return `${after}
	 ORDER BY ${list_page_key_order_sql(key, 'c.id', order_direction)}
	 LIMIT $10`;
};

/**
 * General `cell_list` SQL: cell-driven scan, the view rule
 * (`can_view_cell_sql`) as the visibility predicate.
 */
const build_general_sql = (
	order_by: CellListOrderBy,
	order_direction: ListPageDirection,
	has_after: boolean
): string =>
	`${CALLER_ROLE_GRANTS_CTE}
	 SELECT ${list_projection(order_by)} FROM cell c
	 WHERE ($1::bool OR c.deleted_at IS NULL)
	   AND ($2::text IS NULL OR c.kind = $2::text)
	   AND ($12::cell_visibility IS NULL OR c.visibility = $12::cell_visibility)
	   AND ($3::text IS NULL OR c.refs @> ARRAY[$3]::text[])
	   AND ($4::uuid IS NULL OR c.created_by = $4)
	   AND ($5::text IS NULL OR starts_with(c.path, $5))
	   AND ($11::uuid[] IS NULL OR c.id = ANY($11))
	   AND ($13::uuid IS NULL OR c.root_id = $13)
	   AND ($14::uuid IS NULL OR c.parent_id = $14)
	   AND ${can_view_cell_sql('c', LIST_VIEWER_PARAMS)}${list_tail(order_by, order_direction, has_after)}`;

/**
 * Shared-with-me `cell_list` SQL: the general shape's filters, with the
 * caller's grant footprint (`cell_shared_with_caller_sql`, the caller at
 * `$7`) in place of the visibility predicate. The handler refuses a caller
 * with no acting actor first; the fragment refuses a NULL actor again.
 *
 * `$6` (admin bypass) is not consulted by the filter: an admin asking
 * "what's shared with me" wants their grant footprint, not every cell. It
 * still reads in the projected level, where an admin manages every cell.
 */
const build_shared_with_sql = (
	order_by: CellListOrderBy,
	order_direction: ListPageDirection,
	has_after: boolean
): string =>
	`${CALLER_ROLE_GRANTS_CTE}
	 SELECT ${list_projection(order_by)} FROM cell c
	 WHERE ($1::bool OR c.deleted_at IS NULL)
	   AND ($2::text IS NULL OR c.kind = $2::text)
	   AND ($12::cell_visibility IS NULL OR c.visibility = $12::cell_visibility)
	   AND ($3::text IS NULL OR c.refs @> ARRAY[$3]::text[])
	   AND ($4::uuid IS NULL OR c.created_by = $4)
	   AND ($5::text IS NULL OR starts_with(c.path, $5))
	   AND ($11::uuid[] IS NULL OR c.id = ANY($11))
	   AND ($13::uuid IS NULL OR c.root_id = $13)
	   AND ($14::uuid IS NULL OR c.parent_id = $14)
	   AND ${cell_shared_with_caller_sql('c', '$7')}${list_tail(order_by, order_direction, has_after)}`;

/** A `cell_list` sort field. */
export type CellListOrderBy = 'created_at' | 'updated_at';

/**
 * A row `query_cell_list` reads: the cell, the caller's level on it, and its
 * position under the page's order key (`page_micros`, `db/list_page.ts`).
 */
export interface CellListRow extends CellRow {
	access: CellAccess;
	page_micros: string;
}

/** Parameters for `query_cell_list`. All filter dimensions are optional. */
export interface CellListParams {
	/** Match `cell.kind = ?` (uses `idx_cell_kind`). */
	kind?: string;
	/**
	 * Match `cell.visibility = ?` directly on the top-level column.
	 * Additional narrowing on top of the SQL-side auth visibility
	 * predicate — useful for the public discovery feed where authed
	 * callers must NOT see their own private entries mixed in.
	 */
	visibility?: CellVisibility;
	/** Match cells whose `refs[]` contains this hash (uses `idx_cell_refs`). */
	ref?: FactHash;
	/** Filter to cells created by this actor (uses `idx_cell_created_by`). */
	created_by?: Uuid;
	/**
	 * Filter to cells whose `path` starts with this prefix. Wildcard
	 * metachars in the prefix are NOT special — `starts_with()` does
	 * literal matching.
	 */
	path_prefix?: string;
	/** Scope to a directory subtree by governing root (`cell.root_id = ?`, uses `idx_cell_root`). */
	root_id?: Uuid;
	/** The children of one cell (`cell.parent_id = ?`). */
	parent_id?: Uuid;
	/**
	 * Batch-fetch by id. The visibility predicate still runs, so callers
	 * passing ids they can't view simply get fewer rows back. Order of
	 * the returned rows follows `order_by` / `order_direction`, not the
	 * input list — callers that need positional output (e.g. preserving
	 * a collection's `items[]` order) should re-index client-side. An
	 * empty list matches nothing.
	 */
	ids?: Array<Uuid>;
	/**
	 * The caller the visibility predicate binds — one value for the owner,
	 * admin and grant arms, so visibility and grant admission can't
	 * be read for two different callers. `cell_viewer_from_auth` builds it
	 * from a request context; `CELL_VIEWER_ANONYMOUS` admits public rows
	 * alone, `CELL_VIEWER_UNRESTRICTED` every row.
	 */
	viewer: CellViewer;
	/**
	 * When `true`, narrow to cells admitting the caller via a
	 * `cell_grant` row AND that the caller does not own. Authenticated
	 * only (the viewer must be an `actor`). Combine with `kind` /
	 * `path_prefix` etc. to scope further.
	 */
	shared_with_caller_only?: boolean;
	/** Sort field. Default `created_at`. */
	order_by?: CellListOrderBy;
	/** Sort direction. Default `desc`. */
	order_direction?: ListPageDirection;
	/** The rows to read; `null` or absent reads every match. */
	limit?: number | null;
	/** The position to read after, in this order (a parsed cursor); absent for the first page. */
	after?: ListPagePosition | null;
	/** Include soft-deleted rows. Default `false`. */
	include_deleted?: boolean;
}

/**
 * Derive the `refs` array column value from a cell's `data`: the string
 * values that are exactly a fact hash, deduped and sorted.
 *
 * A ref is a **whole** string value matching the wire fact-hash grammar —
 * `blake3:` followed by exactly sixty-four lowercase hex characters
 * (`is_fact_hash`, `FACT_HASH_EXACT`). A hash inside prose or markup, an
 * uppercase-hex digest, or a `blake3:` string of any other length is not a
 * ref. Refs are what fact serving admits a read through and what cell ref
 * admission gates on a write, so the grammar is exact: a string either is an
 * address or isn't one. Object keys are not walked — only values. (A fact's
 * own `fact_ref` edges are never derived from its bytes — they are the refs its
 * put declares.)
 *
 * Returns `null` (rather than `[]`) when no refs are present — the column
 * is nullable and the `idx_cell_refs` partial index is `WHERE refs IS NOT
 * NULL`, so an empty array would force every cell into the index.
 *
 * Sorts the deduped refs so the stored `text[]` is deterministic and
 * byte-identical to the Rust twin (`fuz_cell`'s `extract_refs`); every ref is
 * ASCII, so the code-unit sort here and the byte sort there agree.
 *
 * @param data - the cell's `data`
 * @returns the sorted refs, or `null` when there are none
 */
export const derive_cell_refs = (data: Json): Array<FactHash> | null => {
	const found: Set<FactHash> = new Set();
	collect_cell_refs(data, found);
	return found.size > 0 ? [...found].sort() : null;
};

const collect_cell_refs = (value: Json, found: Set<FactHash>): void => {
	if (typeof value === 'string') {
		if (is_fact_hash(value)) found.add(value);
		return;
	}
	if (value === null || typeof value !== 'object') return;
	if (Array.isArray(value)) {
		for (const item of value) collect_cell_refs(item, found);
		return;
	}
	for (const v of Object.values(value)) collect_cell_refs(v, found);
};
