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
import type { Json } from '@fuzdev/fuz_util/json.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { is_fact_hash, type FactHash } from '@fuzdev/fuz_util/hash_schemas.ts';
import { assert_row } from './assert_row.ts';
import { iso8601_timestamp_expr, qualify_columns } from './sql_columns.ts';
import {
	CELL_REVIEW_ADMITTED,
	CELL_REVIEW_PENDING,
	CELL_REVIEW_REJECTED,
	cell_review_admits_audience_sql,
	cell_review_admits_editor_sql
} from './cell_review.ts';
import {
	can_view_cell_sql,
	caller_role_grants_cte,
	cell_access_sql,
	cell_grant_admits_caller_sql,
	cell_steward_sql,
	cell_viewer_from_auth,
	root_reviewer_sql,
	cell_viewer_params,
	type CellAccess,
	type CellViewer,
	type CellViewerSqlParams,
	type RootReviewer
} from './cell_access_sql.ts';

import type { CellData } from '../auth/cell_data_schema.ts';
import type { RequestContext } from '../auth/request_context.ts';
import type { CellPolicy, CellVisibility } from '../auth/cell_action_specs.ts';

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
	review_state: string | null;
	/** The content version — `0` at birth, `+ 1` per applied content write. */
	revision: number;
	policy: CellPolicy | null;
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
	'review_state',
	'revision',
	'policy',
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
 * `parent_id` / `root_id` / `review_state` are the directory-tree + lifecycle
 * columns the handler derives (parent containment, governing root, the
 * contribution authorizer's verdict) — likewise write-once / control-gated,
 * never on `CellUpdatePatch`. A cell is born at `revision` `0`. `policy` is a
 * root's contribution policy (the table CHECK refuses one beside a
 * `parent_id`), changed later only by `query_cell_set_policy`.
 */
export interface CellCreateQueryInput {
	data: Json;
	kind?: string | null;
	visibility?: CellVisibility;
	path?: string | null;
	parent_id?: Uuid | null;
	root_id?: Uuid | null;
	review_state?: string | null;
	policy?: CellPolicy | null;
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
		   (data, kind, visibility, path, refs, parent_id, root_id, review_state, policy, created_by)
		 VALUES ($1::jsonb, $2, COALESCE($3::cell_visibility, 'private'::cell_visibility), $4, $5::text[], $6, $7, $8, $9::jsonb, $10)
		 RETURNING ${cell_row_projection('cell')}`,
		[
			JSON.stringify(input.data),
			input.kind ?? null,
			input.visibility ?? null,
			input.path ?? null,
			refs,
			input.parent_id ?? null,
			input.root_id ?? null,
			input.review_state ?? null,
			input.policy == null ? null : JSON.stringify(input.policy),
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

/**
 * The one read's statement: a live cell by id with the caller's level, and
 * with `review` the reviewer and steward answers too, the moderator roles at
 * `$6`. One text for both reads, so the level can't differ between them.
 */
const cell_for_viewer_sql = (review: boolean): string =>
	`WITH ${caller_role_grants_cte('$4', '$5')}
		 SELECT ${cell_row_projection('c')},
		   ${cell_access_sql('c', FOR_VIEWER_PARAMS)} AS access${
					review
						? `,
		   ${root_reviewer_sql('c', FOR_VIEWER_PARAMS, '$6')} AS reviewer,
		   ${cell_steward_sql('c', FOR_VIEWER_PARAMS, '$6')} AS steward`
						: ''
				}
		 FROM cell c
		 WHERE c.id = $1 AND c.deleted_at IS NULL`;

const CELL_FOR_VIEWER_SQL = cell_for_viewer_sql(false);
const CELL_FOR_VIEWER_WITH_REVIEW_SQL = cell_for_viewer_sql(true);

/**
 * Runs the one read for `auth`, the review columns only when
 * `moderator_roles` is given: a read for the level alone computes no reviewer
 * and no steward.
 */
const read_cell_for_viewer = (
	deps: QueryDeps,
	auth: RequestContext | null,
	id: Uuid,
	moderator_roles: ReadonlyArray<string> | null
): Promise<
	| (CellRow & {
			access: CellAccess;
			// the steward arm is NULL where a marker it compares is NULL (an unreviewed cell)
			reviewer?: RootReviewer | null;
			steward?: boolean | null;
	  })
	| undefined
> => {
	const params = [id, ...cell_viewer_params(cell_viewer_from_auth(auth))];
	return moderator_roles === null
		? deps.db.query_one(CELL_FOR_VIEWER_SQL, params)
		: deps.db.query_one(CELL_FOR_VIEWER_WITH_REVIEW_SQL, [...params, moderator_roles]);
};

/**
 * Fetch a live cell by id with the caller's `CellAccess` on it
 * (`cell_access_sql`), in one statement — the one read every cell gate
 * decides on. `query_cell_for_viewer_with_review` adds the review answers.
 *
 * `null` for a missing or soft-deleted id; a cell the caller can't view
 * answers its row at `'none'`, and the caller masks it as the miss, so each
 * costs this one query. The caller is a request context, never a bare
 * viewer (`cell_viewer_from_auth`), so a gate can't read as the unrestricted
 * viewer, which would be the manager of everything. A caller other than the
 * requester (a proposal's author, a context read afresh) passes its own
 * context.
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
	const row = await read_cell_for_viewer(deps, auth, id, null);
	if (!row) return null;
	const { access, ...cell } = row;
	return { cell, access };
};

/**
 * `query_cell_for_viewer` with the caller's review standing on the cell, in
 * the same one statement:
 *
 * - `reviewer` — how the caller reviews the contributions under the cell,
 *   computed as if any cell were a root (`root_reviewer_sql`), `null` when it
 *   doesn't: meaningful only for a root, since a contribution's owner reads
 *   `'manager'` on it.
 * - `steward` — whether the steward arm admits the caller
 *   (`cell_steward_sql`): a reviewer of the cell's live governing root reading
 *   a pending or rejected contribution. Never part of `access`, since a
 *   steward may lack view; only the surfaces `auth/cell_steward.ts` names
 *   consult it.
 *
 * @param deps - query deps
 * @param auth - the caller's request context, or `null` for an unauthenticated one
 * @param id - cell id
 * @param moderator_roles - the registry's `RoleRegistry.moderator_roles`
 * @returns the row and the caller's standing on it, or `null` when no live cell has the id
 */
export const query_cell_for_viewer_with_review = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	id: Uuid,
	moderator_roles: ReadonlyArray<string>
): Promise<{
	cell: CellRow;
	access: CellAccess;
	reviewer: RootReviewer | null;
	steward: boolean;
} | null> => {
	const row = await read_cell_for_viewer(deps, auth, id, moderator_roles);
	if (!row) return null;
	const { access, reviewer, steward, ...cell } = row;
	return { cell, access, reviewer: reviewer ?? null, steward: steward === true };
};

/**
 * The subset of `ids` the caller may view, in one query through the view
 * rule's one SQL form (`can_view_cell_sql`), reading no payload: what a
 * relation read filters its far ends by, so an editor of a public parent
 * can't enumerate private children by id, nor a public cell leak the
 * existence of private linked cells.
 *
 * Soft-deleted cells and ids with no cell are absent (not viewable). The
 * steward arm doesn't apply: a bundle's far end is no review queue
 * (`auth/cell_steward.ts`).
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
 * Lock a live cell's row for a content write, and read it under the lock —
 * what a content verb decides on (`review_state`, `revision`): a direct write
 * or a staged proposal (`auth/cell_proposal_staging.ts`). The lock is
 * `FOR NO KEY UPDATE`, the strength of the write's own `UPDATE`, so a
 * `cell_review` decision and a concurrent content write take turns, and the
 * relation rows the write inserts (whose foreign keys share-lock their
 * endpoints) never wait on it. The first lock the write takes on the cell
 * row; a proposal row comes after it.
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

/** Options for `query_cell_update`. */
export interface CellUpdateQueryOptions {
	/**
	 * Whether a content patch (`data` or `path`) moves `revision`. Default
	 * `true`; a proposal's apply passes `false` and moves it once for the
	 * whole apply (`query_cell_bump_revision`).
	 */
	bump_revision?: boolean;
}

/**
 * Update a cell. Fields left `undefined` in the patch keep their existing
 * value; explicit `null` writes `NULL`. `refs` is re-derived from `data`
 * whenever the patch updates `data`. `updated_at` is bumped to `NOW()`
 * on every successful update.
 *
 * A patch carrying `data` or `path` is a content write: `revision` moves on
 * by one in the same statement (unless `options.bump_revision` is `false`).
 * A patch of `visibility` (or `updated_by`) alone is not — it moves no
 * revision.
 *
 * @param deps - query deps
 * @param id - cell id
 * @param patch - subset of mutable fields
 * @param options - whether a content patch moves `revision`
 * @returns the updated row, or `null` when no row matched (already deleted or
 *   never existed)
 * @mutates `cell` - updates one row
 */
export const query_cell_update = async (
	deps: QueryDeps,
	id: Uuid,
	patch: CellUpdatePatch,
	options?: CellUpdateQueryOptions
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
			(data_provided || path_provided) && options?.bump_revision !== false
		]
	);
	return row ?? null;
};

/**
 * Move a cell's `revision` on by one — a content write made through another
 * table (a field set or deleted on it, an item inserted, moved or deleted
 * under it), or a proposal's whole apply. With `options.updated_by` (an
 * apply, stamped with the proposal's author) `updated_by` and `updated_at`
 * are stamped in the same statement, whatever the apply's ops touched; a
 * direct relation write passes none and leaves them. The callers hold the
 * row lock already (`query_cell_lock_for_write`).
 *
 * @param deps - query deps
 * @param id - the cell whose content the write changed
 * @param options - `updated_by`, the actor to stamp (an apply's author)
 * @returns the row as written, or `null` when no live row matched
 * @mutates `cell` - moves `revision` on one row, and stamps it when asked
 */
export const query_cell_bump_revision = async (
	deps: QueryDeps,
	id: Uuid,
	options?: { updated_by: Uuid }
): Promise<CellRow | null> => {
	const row = await deps.db.query_one<CellRow>(
		options
			? `UPDATE cell SET revision = revision + 1, updated_by = $2, updated_at = NOW()
			   WHERE id = $1 AND deleted_at IS NULL
			   RETURNING ${cell_row_projection('cell')}`
			: `UPDATE cell SET revision = revision + 1
			   WHERE id = $1 AND deleted_at IS NULL
			   RETURNING ${cell_row_projection('cell')}`,
		options ? [id, options.updated_by] : [id]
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
 * `query_scope_lock_exclusive` first, holding no row, and ends the scope's
 * grants and offers (`query_role_grant_revoke_for_scope`), as the
 * `cell_delete` action does for a cell of a registered scope kind. Not
 * recursive: a descendant stays live.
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
 * Write a contribution's `review_state` marker — the outcome `cell_review`
 * computes from the cell's decisions (`cell_review_decision`). The `WHERE`
 * carries the allowed transitions — `'pending'` to either outcome, and
 * `'admitted'` to `'rejected'` (the reviewer's takedown) — and
 * `revision = expected_revision`, so the marker binds to the content the
 * decision was made on. The handler classifies under the row lock first
 * (`query_cell_lock_for_write`), so a miss here is a bug, not a race. A
 * rejected or unreviewed cell never moves.
 *
 * `visibility` is never touched — the marker alone hides a pending or
 * rejected contribution. `updated_at` is stamped; `updated_by` is not — the
 * marker isn't content, and the column is readable by whoever reads the
 * cell, so stamping it would name the reviewer to the author (who reads
 * decisions without `decided_by`).
 *
 * `review_state` is deliberately **not** writable through `query_cell_update`
 * (it's absent from `CellUpdatePatch`) — gating the transition on a dedicated
 * query (with the manage-tier authority check in the handler) is what stops an
 * author admitting their own pending cell.
 *
 * @param deps - query deps
 * @param id - cell id
 * @param review_state - the outcome to write (`'admitted'` | `'rejected'`)
 * @param options - `expected_revision`, the revision decided on
 * @returns the updated row, or `null` when no live row in an allowed from-state at `expected_revision` matched
 * @mutates `cell` - sets `review_state` on one row
 */
export const query_cell_set_review_state = async (
	deps: QueryDeps,
	id: Uuid,
	review_state: typeof CELL_REVIEW_ADMITTED | typeof CELL_REVIEW_REJECTED,
	options: { expected_revision: number }
): Promise<CellRow | null> => {
	const row = await deps.db.query_one<CellRow>(
		`UPDATE cell SET
		   review_state = $2,
		   updated_at = NOW()
		 WHERE id = $1 AND deleted_at IS NULL
		   AND revision = $3::int
		   AND (review_state = '${CELL_REVIEW_PENDING}'
		     OR ($2::text = '${CELL_REVIEW_REJECTED}' AND review_state = '${CELL_REVIEW_ADMITTED}'))
		 RETURNING ${cell_row_projection('cell')}`,
		[id, review_state, options.expected_revision]
	);
	return row ?? null;
};

/** What `query_cell_set_policy` answers: the updated root and the policy it replaced. */
export interface CellSetPolicyResult {
	cell: CellRow;
	/** The root's `policy` as the `UPDATE` found it, under the row lock it writes with. */
	previous_policy: CellPolicy | null;
}

/**
 * Replace a root's contribution `policy` (the `cell_policy_set` verb's write);
 * `null` clears it.
 *
 * The `WHERE` carries `parent_id IS NULL`, so only a root ever takes a policy
 * — the table CHECK's rule restated where the write is. `updated_at` /
 * `updated_by` are stamped.
 *
 * The replaced policy is read by the statement that writes, from a
 * `FOR UPDATE` subquery: a concurrent set waits on that row lock and then
 * reads the committed value, so the audit's `previous_policy` is the value
 * this write replaced, never one a racing set already overwrote.
 *
 * `policy` is deliberately **not** writable through `query_cell_update` (it's
 * absent from `CellUpdatePatch`): `data` writes gate on edit authority, which
 * an editor grant carries, and the policy decides who may contribute under the
 * root, so it changes only through this query behind the handler's
 * manage-tier check.
 *
 * @param deps - query deps
 * @param id - the root's id
 * @param policy - the new policy, or `null` to clear it
 * @param options - `updated_by` records the manager
 * @returns the updated row and the policy it replaced, or `null` when no active root
 *   matched (a raced delete)
 * @mutates `cell` - sets `policy` on one root
 */
export const query_cell_set_policy = async (
	deps: QueryDeps,
	id: Uuid,
	policy: CellPolicy | null,
	options: { updated_by?: Uuid | null }
): Promise<CellSetPolicyResult | null> => {
	const row = await deps.db.query_one<CellRow & { previous_policy: CellPolicy | null }>(
		`UPDATE cell SET
		   policy = $2::jsonb,
		   updated_by = $3,
		   updated_at = NOW()
		 FROM (
		   SELECT p.id, p.policy AS previous_policy FROM cell p
		   WHERE p.id = $1 AND p.deleted_at IS NULL AND p.parent_id IS NULL
		   FOR UPDATE
		 ) prev
		 WHERE cell.id = prev.id
		 RETURNING ${cell_row_projection('cell')}, prev.previous_policy`,
		[id, policy === null ? null : JSON.stringify(policy), options.updated_by ?? null]
	);
	if (!row) return null;
	const { previous_policy, ...cell } = row;
	return { cell, previous_policy };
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
 * Filterable list query for the generic `cell_list` RPC.
 *
 * Takes a flat filter shape (single optional clause per dimension; the
 * `cell_list` API explicitly does NOT support OR'd alternatives within a
 * dimension — keep it simple) plus an optional viewer-aware visibility
 * predicate.
 *
 * The visibility predicate is the view rule or the steward arm:
 *
 * ```
 * (is_admin
 *  OR (actor_id IS NOT NULL AND created_by = actor_id)
 *  OR (<review_state admits an audience> AND (
 *       cell.visibility = 'public'
 *       OR (actor_id IS NOT NULL AND <grant admits caller>)))
 *  OR (<review_state admits an editor> AND actor_id IS NOT NULL
 *      AND <editor grant admits caller>)
 *  OR (actor_id IS NOT NULL AND <pending or rejected contribution>
 *      AND <viewer owns or moderates its live governing root>))
 * ```
 *
 * where `is_admin` and `actor_id` are the viewer's bind values
 * (`cell_viewer_params`): an `unrestricted` viewer binds `is_admin`, an
 * `anonymous` one no actor.
 *
 * The review rules are `cell_review_admits_audience_sql`,
 * `cell_review_admits_editor_sql` and `cell_review_is_stewardable_sql`
 * (`db/cell_review.ts`). The last arm
 * is the steward arm (`cell_steward_sql`, `auth/cell_steward.ts`) — a root owner or a moderator
 * of the root (one of `moderator_roles` among the viewer's role grants,
 * scoped to the root; a global grant never matches) reads the review queue
 * under it; a global admin is already admitted.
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
 * takes a **different SQL shape**: instead of layering an extra
 * conjunction on the cell-driven scan, it semi-joins through
 * `cell_grant`, letting the planner drive from the (typically tiny)
 * admitted-grant set via `idx_cell_grant_actor` /
 * `idx_cell_grant_role_scope` rather than scanning every cell row. For a
 * sharee with N grants over a table of M cells, the cost drops from
 * O(M) to O(N + matched-cells). Owner-is-implicit (a cell's owner never
 * appears as a grant principal) means the grants branch is itself
 * owner-excluding, but the explicit `created_by IS DISTINCT FROM caller`
 * guards against any future deviation. The shared_with branch does NOT
 * bypass for admin: an admin asking "what's shared with me" wants their
 * own grant footprint, not every cell. A grant admits there as in
 * `can_view_cell_sql` — any level while the cell's review_state admits an audience,
 * an `editor` grant on a pending contribution too — and the steward arm
 * doesn't apply: a grant footprint is not a review queue.
 *
 * Soft-deleted rows are excluded by default; opt-in via `include_deleted`.
 *
 * @param deps - query deps
 * @param params - filter + visibility + ordering + pagination
 * @returns matching rows, ordered per `order_by` / `order_direction`, then by `id` the same way, so a page boundary between equal timestamps is stable
 */
export const query_cell_list = async (
	deps: QueryDeps,
	params: CellListParams
): Promise<Array<CellRow>> => {
	const order_column = params.order_by === 'updated_at' ? 'updated_at' : 'created_at';
	const order_direction = params.order_direction === 'asc' ? 'ASC' : 'DESC';

	const shared_with_caller_only = params.shared_with_caller_only === true;

	// Column references and `$N::type` placeholders are interpolated; user
	// values flow exclusively through the parameterized array below.
	//
	// `starts_with(path, $5)` is used instead of `LIKE $5 || '%'` so caller-
	// supplied wildcards (`%`, `_`, `\`) match literally — Postgres 11+ has
	// the function and pglite/PG 16 supports it.
	//
	// Two SQL shapes share the same 16-param positional layout, the viewer at
	// `$6`–`$9` (`cell_viewer_params`, whose role-grant arrays are unzipped
	// from pairs, so `unnest` never null-pads one into an any-scope grant):
	//
	// - `shared_with_caller_only: false` — cell-driven scan with the
	//   visibility predicate (admin / public / owner / grant-admits).
	// - `shared_with_caller_only: true` — grant-driven semi-join: the
	//   planner walks `cell_grant` first via partial indexes
	//   (`idx_cell_grant_actor`, `idx_cell_grant_role_scope`) and probes
	//   `cell` by id, instead of scanning every row in `cell`.
	const sql = shared_with_caller_only
		? build_shared_with_sql(order_column, order_direction)
		: build_general_sql(order_column, order_direction);

	return deps.db.query<CellRow>(sql, [
		params.include_deleted === true,
		params.kind ?? null,
		params.ref ?? null,
		params.created_by ?? null,
		params.path_prefix ?? null,
		...cell_viewer_params(params.viewer),
		params.limit ?? null,
		params.offset ?? 0,
		// an empty list names no cell (matches nothing), as on the Rust spine
		params.ids ?? null,
		params.visibility ?? null,
		params.root_id ?? null,
		params.review_state ?? null,
		params.moderator_roles
	]);
};

/**
 * The caller's `(role, scope_id)` role_grant pairs, materialized once per
 * query so the role-grant predicate doesn't re-scan `unnest()` per outer row.
 * Shared by both SQL shapes.
 */
const CALLER_ROLE_GRANTS_CTE = `WITH ${caller_role_grants_cte('$8', '$9')}`;

/**
 * General `cell_list` SQL: cell-driven scan, full visibility predicate — the
 * view rule (`can_view_cell_sql`), then the steward arm (`cell_steward_sql`,
 * with the `$16` moderator roles; a global admin is already in through `$6`).
 */
const build_general_sql = (order_column: string, order_direction: string): string =>
	`${CALLER_ROLE_GRANTS_CTE}
	 SELECT ${cell_row_projection('c')} FROM cell c
	 WHERE ($1::bool OR c.deleted_at IS NULL)
	   AND ($2::text IS NULL OR c.kind = $2::text)
	   AND ($13::cell_visibility IS NULL OR c.visibility = $13::cell_visibility)
	   AND ($3::text IS NULL OR c.refs @> ARRAY[$3]::text[])
	   AND ($4::uuid IS NULL OR c.created_by = $4)
	   AND ($5::text IS NULL OR starts_with(c.path, $5))
	   AND ($12::uuid[] IS NULL OR c.id = ANY($12))
	   AND ($14::uuid IS NULL OR c.root_id = $14)
	   AND ($15::text IS NULL OR c.review_state = $15::text)
	   AND (
	     ${can_view_cell_sql('c', { is_admin: '$6', actor_id: '$7' })}
	     OR ${cell_steward_sql('c', { is_admin: '$6', actor_id: '$7' }, '$16')}
	   )
	 ORDER BY c.${order_column} ${order_direction} NULLS LAST, c.id ${order_direction}
	 LIMIT $10 OFFSET $11`;

/**
 * Shared-with-me `cell_list` SQL: grant-driven semi-join. The `IN
 * (SELECT g.cell_id ...)` form lets the planner walk `cell_grant`
 * first via the partial indexes on `actor_id` / `(role, scope_id)`,
 * then probe `cell` by primary key. For a sharee with a few grants
 * over a large `cell` table this is dramatically faster than the
 * cell-driven `EXISTS` form.
 *
 * `$7::uuid IS NOT NULL` is asserted by the handler (anonymous callers
 * are rejected at the action layer), but we re-encode it as
 * `created_by IS DISTINCT FROM $7` so a NULL caller actor (defense in
 * depth) doesn't accidentally admit cells with NULL `created_by`.
 *
 * `$6` (admin bypass) is intentionally not consulted: an admin asking
 * "what's shared with me" wants their grant footprint, not every cell.
 */
const build_shared_with_sql = (order_column: string, order_direction: string): string =>
	`${CALLER_ROLE_GRANTS_CTE}
	 SELECT ${cell_row_projection('c')} FROM cell c
	 WHERE ($1::bool OR c.deleted_at IS NULL)
	   AND ($2::text IS NULL OR c.kind = $2::text)
	   AND ($13::cell_visibility IS NULL OR c.visibility = $13::cell_visibility)
	   AND ($3::text IS NULL OR c.refs @> ARRAY[$3]::text[])
	   AND ($4::uuid IS NULL OR c.created_by = $4)
	   AND ($5::text IS NULL OR starts_with(c.path, $5))
	   AND ($12::uuid[] IS NULL OR c.id = ANY($12))
	   AND ($14::uuid IS NULL OR c.root_id = $14)
	   AND ($15::text IS NULL OR c.review_state = $15::text)
	   AND $7::uuid IS NOT NULL
	   AND c.created_by IS DISTINCT FROM $7
	   AND (
	     (${cell_review_admits_audience_sql('c')} AND c.id IN (
	       SELECT g.cell_id FROM cell_grant g
	       WHERE ${cell_grant_admits_caller_sql('g', '$7')}
	     ))
	     OR (${cell_review_admits_editor_sql('c')} AND c.id IN (
	       SELECT g.cell_id FROM cell_grant g
	       WHERE g.level = 'editor' AND ${cell_grant_admits_caller_sql('g', '$7')}
	     ))
	   )
	   -- $6 (viewer.is_admin) intentionally not consulted: an admin
	   -- asking "what's shared with me" wants their grant footprint, not
	   -- every cell. Cast-only reference keeps the param's type known to
	   -- the planner so the shared 16-param positional layout stays valid.
	   -- $16 (moderator_roles) likewise: the steward arm doesn't apply to a
	   -- grant footprint.
	   AND $6::bool IS NOT NULL
	   AND $16::text[] IS NOT NULL
	 ORDER BY c.${order_column} ${order_direction} NULLS LAST, c.id ${order_direction}
	 LIMIT $10 OFFSET $11`;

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
	/**
	 * Filter by review lifecycle marker (`'pending'` drives the review queue via
	 * `idx_cell_review_pending`).
	 *
	 * The visibility predicate still applies, so `{root_id, review_state:
	 * 'pending'}` is the queue for the callers who review it — a global admin,
	 * and the governing root's owner and moderators through the steward arm —
	 * while each author sees only their own entries.
	 */
	review_state?: string;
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
	 * admin, grant and steward arms, so visibility and grant admission can't
	 * be read for two different callers. `cell_viewer_from_auth` builds it
	 * from a request context; `CELL_VIEWER_ANONYMOUS` admits public rows
	 * alone, `CELL_VIEWER_UNRESTRICTED` every row.
	 */
	viewer: CellViewer;
	/**
	 * The registry's `RoleRegistry.moderator_roles` — the steward arm admits a
	 * caller holding one of them scoped to the governing root (`root_reviewer_sql`'s
	 * moderator arm), read from the viewer's role grants. Empty admits no
	 * moderator.
	 */
	moderator_roles: ReadonlyArray<string>;
	/**
	 * When `true`, narrow to cells admitting the caller via a
	 * `cell_grant` row AND that the caller does not own. Authenticated
	 * only (the viewer must be an `actor`). Combine with `kind` /
	 * `path_prefix` etc. to scope further.
	 */
	shared_with_caller_only?: boolean;
	/** Sort column. Default `created_at`. */
	order_by?: 'created_at' | 'updated_at';
	/** Sort direction. Default `desc`. */
	order_direction?: 'asc' | 'desc';
	/** Page size. */
	limit?: number;
	/** Page offset. */
	offset?: number;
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
