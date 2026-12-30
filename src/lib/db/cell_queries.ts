/**
 * Queries on the `cell` table.
 *
 * Only the reads that take a caller check access. The others answer any cell, so
 * their caller gates first.
 *
 * A soft-deleted cell reads as missing, and its `path` is free for another cell. Only
 * `query_cell_get` and `query_cell_find` can include one (`include_deleted`).
 *
 * `refs` is derived from `data` by every write of `data` (`derive_cell_refs`), so no
 * input takes it.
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
	find_page_key_after_sql,
	find_page_key_micros_sql,
	find_page_key_order_sql,
	type FindPageDirection,
	type FindPagePosition
} from './find_page.ts';
import {
	can_view_cell_sql,
	caller_role_grants_cte,
	cell_access_sql,
	cell_shared_with_caller_sql,
	cell_caller_from_auth,
	cell_caller_params,
	type CellAccess,
	type CellCaller,
	type CellCallerSqlParams
} from './cell_access_sql.ts';

import type { CellData } from '../auth/cell_data_schema.ts';
import type { RequestContext } from '../auth/request_context.ts';
import type { CellVisibility } from '../auth/cell_json_schema.ts';

/**
 * A `cell` row and its `grant_count`. `data` is typed as `CellData` and not checked on
 * read.
 *
 * Answer a client with `to_cell_json(row, access)`, never the row: `updated_by` is
 * only for a caller who edits the cell, and `grant_count` for one who manages it.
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
	/**
	 * The content version: `0` at creation. A `query_cell_update` with `data` or `path` adds
	 * one. The field and item queries don't: call `query_cell_bump_revision` with them.
	 */
	revision: number;
	created_at: string;
	/** When `revision` last moved, or `null` at `0`. A delete leaves it. */
	updated_at: string | null;
	deleted_at: string | null;
	created_by: Uuid | null;
	/**
	 * Who made the last content write. `null` before one, and after a `query_cell_update`
	 * that cleared it. One that left it out keeps the writer before.
	 */
	updated_by: Uuid | null;
	/** How many `cell_grant` rows the cell has. */
	grant_count: number;
}

/**
 * The `cell` columns, named so that a read fails when the database lacks one. A
 * `SELECT *` would leave it out silently, and a missing `deleted_at` would then read as
 * `undefined`. `grant_count` isn't a column: `cell_row_projection` adds it.
 *
 * Keep in sync with `CellRow`, the DDL in `db/cell_migrations/full_cell_schema.sql`,
 * and the order of the Rust twin's `cell_columns` (`fuz_cell`), which decodes by
 * position.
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

/** The timestamp override by row qualifier, for `cell_row_projection`. */
const cell_expr = iso8601_timestamp_expr(CELL_COLUMNS, ['created_at', 'updated_at', 'deleted_at']);

/**
 * The SQL projection that reads a whole `CellRow`: `CELL_COLUMNS` and the
 * `grant_count`. For your own reads of `cell` use this. A row read with `CELL_COLUMNS` alone
 * typechecks as a `CellRow` but has no `grant_count`, and `to_cell_json` then answers a
 * manager without one.
 *
 * Twin of `fuz_cell`'s `cell_columns`.
 *
 * @param alias - the row qualifier: the query's alias for `cell`, or `cell` itself when it has none, as in a `RETURNING`
 */
export const cell_row_projection = (alias: string): string =>
	`${qualify_columns(CELL_COLUMNS, alias, cell_expr(alias))}, (SELECT COUNT(*)::int FROM cell_grant WHERE cell_id = ${alias}.id) AS grant_count`;

/**
 * Input for `query_cell_create` and `query_cell_create_with_id`. `kind`, `parent_id`,
 * and `root_id` are set here or never: `query_cell_update` doesn't take them.
 */
export interface CellCreateQueryInput {
	data: Json;
	kind?: string | null;
	/** @default 'private' */
	visibility?: CellVisibility;
	path?: string | null;
	parent_id?: Uuid | null;
	/** The parent's `root_id`, or the parent's id when it is a root. Not derived here, or checked against `parent_id`. */
	root_id?: Uuid | null;
	/** The owner. Omitted, the cell has none. */
	created_by?: Uuid | null;
}

/** What `query_cell_update` changes. An `undefined` field is left as it is, and `null` clears `path` or `updated_by`. */
export interface CellUpdatePatch {
	data?: Json;
	visibility?: CellVisibility;
	path?: string | null;
	/** Who is writing `data` or `path`. Omit it for a write no actor made, to keep the last writer. */
	updated_by?: Uuid | null;
}

export interface CellFindOptions {
	limit?: number;
	offset?: number;
	include_deleted?: boolean;
}

/** The parameters `$1` to `$8` of both inserts. */
const cell_create_params = (input: CellCreateQueryInput): Array<unknown> => [
	JSON.stringify(input.data),
	input.kind ?? null,
	input.visibility ?? null,
	input.path ?? null,
	derive_cell_refs(input.data),
	input.parent_id ?? null,
	input.root_id ?? null,
	input.created_by ?? null
];

/**
 * Insert a cell with a random id, at `revision` `0` with `updated_at` and `updated_by`
 * NULL.
 *
 * Throws the driver's unique violation (`is_pg_unique_violation`) when a live cell has the
 * `path`.
 */
export const query_cell_create = async (
	deps: QueryDeps,
	input: CellCreateQueryInput
): Promise<CellRow> => {
	const row = await deps.db.query_one<CellRow>(
		`INSERT INTO cell
		   (data, kind, visibility, path, refs, parent_id, root_id, created_by)
		 VALUES ($1::jsonb, $2, COALESCE($3::text, 'private'), $4, $5::text[], $6, $7, $8)
		 RETURNING ${cell_row_projection('cell')}`,
		cell_create_params(input)
	);
	return assert_row(row, 'INSERT INTO cell');
};

/**
 * Insert a cell under `id`, as `query_cell_create` does, or answer `null` and write
 * nothing when a cell has the id, a soft-deleted one included.
 *
 * It waits for another transaction's uncommitted insert of the same id. After a `null`, a
 * new statement at READ COMMITTED reads the row that won.
 *
 * Never pass an id a client picked: a `null` would tell it that someone's cell exists.
 * `auth/cell_derived_id.ts` derives one that no other actor's request can name.
 *
 * Throws the driver's unique violation (`is_pg_unique_violation`) when a live cell has the
 * `path`.
 */
export const query_cell_create_with_id = async (
	deps: QueryDeps,
	id: Uuid,
	input: CellCreateQueryInput
): Promise<CellRow | null> => {
	const row = await deps.db.query_one<CellRow>(
		`INSERT INTO cell
		   (data, kind, visibility, path, refs, parent_id, root_id, created_by, id)
		 VALUES ($1::jsonb, $2, COALESCE($3::text, 'private'), $4, $5::text[], $6, $7, $8, $9)
		 ON CONFLICT (id) DO NOTHING
		 RETURNING ${cell_row_projection('cell')}`,
		[...cell_create_params(input), id]
	);
	return row ?? null;
};

/**
 * A cell by id, or `null` when there is none or it is soft-deleted. It checks no access
 * (`query_cell_for_caller` does).
 *
 * @param options.include_deleted - also answers a soft-deleted cell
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

/** Where the caller reads bind the caller, after the cell id at `$1`. */
const FOR_CALLER_PARAMS: CellCallerSqlParams = { is_admin: '$2', actor_id: '$3' };

const CELL_FOR_CALLER_CTE = `WITH ${caller_role_grants_cte('$4', '$5')}`;

const CELL_FOR_CALLER_ACCESS = `${cell_access_sql('c', FOR_CALLER_PARAMS)} AS access`;

/**
 * The source and filter of both caller reads, shared so that the level and the live-row
 * rule can't differ between them.
 */
const CELL_FOR_CALLER_TAIL = `
		 FROM cell c
		 WHERE c.id = $1 AND c.deleted_at IS NULL`;

const CELL_FOR_CALLER_SQL = prepared_sql(`${CELL_FOR_CALLER_CTE}
		 SELECT ${cell_row_projection('c')},
		   ${CELL_FOR_CALLER_ACCESS}${CELL_FOR_CALLER_TAIL}`);

const CELL_ACCESS_FOR_CALLER_SQL = prepared_sql(`${CELL_FOR_CALLER_CTE}
		 SELECT ${CELL_FOR_CALLER_ACCESS}${CELL_FOR_CALLER_TAIL}`);

type CellForCallerRow = CellRow & { access: CellAccess };

/** The caller reads' bind values, `$1` through `$5`. */
const cell_for_caller_params = (
	auth: RequestContext | null,
	id: Uuid
): [Uuid, ...ReturnType<typeof cell_caller_params>] => [
	id,
	...cell_caller_params(cell_caller_from_auth(auth))
];

/**
 * A live cell by id with the caller's level on it (`cell_access_sql`), read in one
 * statement. A cell the caller can't view answers its row at `'none'`: treat it as a miss.
 *
 * It takes a request context and not a `CellCaller`, so that a gate can't read as
 * the unrestricted caller, which manages every cell.
 *
 * To decide under a row lock, run this as a second statement after the lock,
 * never as a column of the locking `SELECT`. At READ COMMITTED a lock that waited
 * re-reads only the row it locked. A subquery on `cell_grant` keeps the statement's
 * first snapshot, so a grant revoked during the wait would still admit.
 *
 * @param auth - `null` for an unauthenticated caller
 * @returns `null` when no live cell has the id
 */
export const query_cell_for_caller = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	id: Uuid
): Promise<{ cell: CellRow; access: CellAccess } | null> => {
	const params = cell_for_caller_params(auth, id);
	const row = await deps.db.query_one<CellForCallerRow>(CELL_FOR_CALLER_SQL, params);
	if (!row) return null;
	const { access, ...cell } = row;
	return { cell, access };
};

/**
 * The caller's level on a live cell, as `query_cell_for_caller` reads it, without the
 * row. For a decision that doesn't need the row, whose `data` can be large. Under a row
 * lock, run it as its own statement after the lock (`query_cell_for_caller`).
 *
 * @param auth - `null` for an unauthenticated caller
 * @returns `'none'` for a cell the caller can't view, and `null` when no live cell has the id
 */
export const query_cell_access_for_caller = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	id: Uuid
): Promise<CellAccess | null> => {
	const params = cell_for_caller_params(auth, id);
	const row = await deps.db.query_one<{ access: CellAccess }>(CELL_ACCESS_FOR_CALLER_SQL, params);
	return row ? row.access : null;
};

/**
 * Whether a live cell of `kind` has this id. Twin of the Rust
 * `fuz_cell::cell_queries::query_cell_live_of_kind`.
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
 * The id of the live cell at `path`, or `null`. It checks no access: read the cell by the id
 * with `query_cell_for_caller`.
 *
 * Twin of the Rust `fuz_cell::cell_queries::query_cell_id_by_path`.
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

/** The live cell at `path`, or `null`. It checks no access. */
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
 * The live cells among `ids`, in no particular order. It checks no access
 * (`query_cell_load_many_within` does). An id with no live cell is left out, and a repeated one answers
 * one row.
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
 * The SQL of a page of whole cells that ends where their `data` passes a bound.
 *
 * It walks `page` in order, adding each cell's `data` in bytes of jsonb text, and stops
 * at the cell that crosses the bound, which is left out unless it is the first. None
 * after it is weighed.
 *
 * Each row carries `page_next_id`, the id of the row after it in `page`, answered or not.
 *
 * The recursion keeps to SQL that pglet runs, which has no window `SUM`.
 *
 * @param role_grants - the `caller_role_grants_cte` that `page` and `projection` read
 * @param page - a query of `n` and `id`, `n` counting the page's cells from 1 with no gap
 * @param projection - what to select of each cell, under the alias `c`
 * @param data_bytes_max - the bound's placeholder
 */
const cell_page_within_sql = (
	role_grants: string,
	page: string,
	projection: string,
	data_bytes_max: string
): string =>
	`WITH RECURSIVE ${role_grants}, page AS (
	   ${page}
	 ), fit(n, bytes) AS (
	   SELECT page.n, octet_length(c.data::text)::bigint
	   FROM page JOIN cell c ON c.id = page.id
	   WHERE page.n = 1
	   UNION ALL
	   SELECT page.n, fit.bytes + octet_length(c.data::text)
	   FROM fit JOIN page ON page.n = fit.n + 1 JOIN cell c ON c.id = page.id
	   WHERE fit.bytes <= ${data_bytes_max}::bigint
	 )
	 SELECT ${projection}, next.id AS page_next_id
	 FROM fit JOIN page ON page.n = fit.n JOIN cell c ON c.id = page.id
	 LEFT JOIN page next ON next.n = fit.n + 1
	 WHERE fit.n = 1 OR fit.bytes <= ${data_bytes_max}::bigint
	 ORDER BY fit.n`;

/**
 * The live cells among `ids` that `caller` can view, in the order `ids` first names them,
 * each once, up to `data_bytes_max` of `data` in all and at least one. When some were left
 * out, the last row's `page_next_id` is the first of them.
 *
 * @param data_bytes_max - in bytes of jsonb text (`query_cell_data_bytes`)
 */
export const query_cell_load_many_in_order = async (
	deps: QueryDeps,
	caller: CellCaller,
	ids: ReadonlyArray<Uuid>,
	data_bytes_max: number
): Promise<Array<Omit<CellFindRow, 'page_micros'>>> => {
	if (ids.length === 0) return [];
	const params: CellCallerSqlParams = { is_admin: '$3', actor_id: '$4' };
	return deps.db.query<Omit<CellFindRow, 'page_micros'>>(
		cell_page_within_sql(
			caller_role_grants_cte('$5', '$6'),
			`SELECT row_number() OVER (ORDER BY s.n) AS n, c.id
	   FROM unnest($1::uuid[]) WITH ORDINALITY AS s(id, n) JOIN cell c ON c.id = s.id
	   WHERE c.deleted_at IS NULL
	     AND ${can_view_cell_sql('c', params)}`,
			`${cell_row_projection('c')}, ${cell_access_sql('c', params)} AS access`,
			'$2'
		),
		[[...new Set(ids)], data_bytes_max, ...cell_caller_params(caller)]
	);
};

/**
 * The size of `data` in bytes of jsonb text, as `query_cell_load_many_within` weighs a stored
 * cell. It can exceed the size of the JSON sent: jsonb text spaces its separators and writes
 * a number out in full.
 */
export const query_cell_data_bytes = async (deps: QueryDeps, data: Json): Promise<number> =>
	assert_row(
		await deps.db.query_one<{ bytes: number }>(`SELECT octet_length($1::jsonb::text) AS bytes`, [
			JSON.stringify(data)
		]),
		'weigh cell data'
	).bytes;

/**
 * The live cells among `ids` that `caller` can view, in no particular order, or `null` when
 * their `data` weighs more than `data_bytes_max` in all. An id left out weighs nothing.
 *
 * For copying cells, a copy for each id given: a repeated id weighs once for each time, and
 * answers one row.
 *
 * One statement checks the view, weighs, and loads, so no row is loaded past the bound, and
 * none can grow or turn private between the steps.
 *
 * @param data_bytes_max - in bytes of jsonb text (`query_cell_data_bytes`)
 */
export const query_cell_load_many_within = async (
	deps: QueryDeps,
	caller: CellCaller,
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
		[ids, data_bytes_max, ...cell_caller_params(caller)]
	);
	if (!rows[0]?.within) return null;
	const cells: Array<CellRow> = [];
	for (const { within: _, ...cell } of rows) {
		if (cell.id !== null) cells.push(cell);
	}
	return cells;
};

/**
 * Lock a live cell's row for a content write or a delete, until the transaction ends, and
 * read it under the lock.
 *
 * The lock is `FOR NO KEY UPDATE`, which two writes to one cell take in turn. It
 * doesn't block the foreign keys of a field or item row inserted meanwhile. Take it before
 * any role grant's lock: the other order can deadlock (`query_cell_delete`).
 *
 * @returns the row as locked, or `null` when no live cell has the id. After a wait, `grant_count` can be the count from before it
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
 * Lock a live cell's row for a change to its grants, until the transaction ends.
 *
 * The lock is `FOR SHARE`, the weakest that conflicts with a content write's
 * (`query_cell_lock_for_write`), so the change and a write take turns, and two grant changes
 * don't wait on each other for it. Read the caller's level after it, as a second
 * statement (`query_cell_access_for_caller`).
 *
 * @returns `null` when no live cell has the id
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
 * Update a live cell. A patch with `data` or `path` is a content write: it adds one to
 * `revision` and sets `updated_at`, even when the value is the same. Any other patch moves
 * neither. `updated_by` is written whenever the patch has it, so leave it out of a patch
 * with neither `data` nor `path`.
 *
 * Throws the driver's unique violation (`is_pg_unique_violation`) when another live cell
 * has the `path`.
 *
 * @returns the row as written, or `null` when no live cell has the id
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
		   visibility = CASE WHEN $9::bool THEN $10::text ELSE visibility END,
		   revision   = CASE WHEN $11::bool THEN revision + 1 ELSE revision END,
		   updated_at = CASE WHEN $11::bool THEN NOW() ELSE updated_at END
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
 * Add one to a cell's `revision` and set its `updated_at` and `updated_by`, for a content
 * write made in another table: a field or an item of the cell. Lock the row first
 * (`query_cell_lock_for_write`).
 *
 * @param updated_by - the actor that made the write
 * @returns the row as written, or `null` when no live cell has the id
 */
export const query_cell_bump_revision = async (
	deps: QueryDeps,
	id: Uuid,
	updated_by: Uuid
): Promise<CellRow | null> => {
	const row = await deps.db.query_one<CellRow>(
		`UPDATE cell SET
		   revision   = revision + 1,
		   updated_at = NOW(),
		   updated_by = $2
		 WHERE id = $1 AND deleted_at IS NULL
		 RETURNING ${cell_row_projection('cell')}`,
		[id, updated_by]
	);
	return row ?? null;
};

/**
 * Soft-delete a cell. It sets `deleted_at` alone, so the row keeps its last edit and
 * doesn't say who deleted it: write an audit row for that. The cells under it stay live.
 *
 * It ends no role grants. For a cell that is a role-grant scope
 * (`create_cell_scope_kind`), do what the `cell_delete` action does, in this order:
 *
 * 1. `query_scope_lock_exclusive`, holding no row
 * 2. `query_cell_lock_for_write`
 * 3. `query_role_grant_revoke_for_scope`
 * 4. this
 *
 * A content write locks the cell's row and then its role grants, so ending the grants
 * before locking the row can deadlock with one.
 *
 * @returns `false` when no live cell has the id
 */
export const query_cell_delete = async (deps: QueryDeps, id: Uuid): Promise<boolean> => {
	const row = await deps.db.query_one<{ id: Uuid }>(
		`UPDATE cell SET deleted_at = NOW()
		 WHERE id = $1 AND deleted_at IS NULL
		 RETURNING id`,
		[id]
	);
	return row !== undefined;
};

/**
 * The live cells of a kind, newest first by `created_at`, then by id descending. It checks no
 * access: `query_cell_find` does.
 *
 * @param options.limit - omitted, every cell of the kind
 */
export const query_cell_find_by_kind = async (
	deps: QueryDeps,
	kind: string,
	options?: Pick<CellFindOptions, 'limit' | 'offset'>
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
 * The order's tag in a `cell_find` cursor (`db/find_page.ts`): `cell_cd`, `cell_ca`,
 * `cell_ud`, or `cell_ua`, for `created_at` or `updated_at`, descending or
 * ascending. Twin of the Rust `cell_find_order_tag`.
 */
export const cell_find_order_tag = (
	order_by: CellFindOrderBy,
	order_direction: FindPageDirection
): string =>
	`cell_${order_by === 'updated_at' ? 'u' : 'c'}${order_direction === 'asc' ? 'a' : 'd'}`;

/**
 * The SQL sort key over the alias `c`. `updated_at` is NULL until the first content write,
 * and until then the cell sorts by its creation, so the key is never NULL. Twin
 * of the Rust `CellFindOrderBy::key_sql`.
 */
const cell_find_key_sql = (order_by: CellFindOrderBy): string =>
	order_by === 'updated_at' ? 'COALESCE(c.updated_at, c.created_at)' : 'c.created_at';

/**
 * One page of the cells the caller may view (`can_view_cell_sql`) that match every
 * filter given, each with the caller's level (`access`) and its page position (`page_micros`).
 *
 * Ordered by the sort field, then by id in the same direction.
 *
 * A page ends before `limit` where its cells' `data` passes `data_bytes_max`, so a short
 * page isn't the last one. The next page starts after the last row kept, when that row
 * has a `page_next_id`. To see past a page that ends by `limit`, ask for one row more.
 */
export const query_cell_find = async (
	deps: QueryDeps,
	params: CellFindParams
): Promise<Array<CellFindRow>> => {
	const order_by = params.order_by ?? 'created_at';
	const order_direction = params.order_direction ?? 'desc';
	const shared_with_caller_only = params.shared_with_caller_only === true;

	// Both builders share the placeholders below: the caller at `$6` to `$9`
	// (`cell_caller_params`), the bound at `$15`, and `after`, when given, at `$16`
	// and `$17`.
	// Only placeholders and column names are interpolated, never a value.
	const { after } = params;
	const sql = (shared_with_caller_only ? build_shared_with_sql : build_general_sql)(
		order_by,
		order_direction,
		after != null
	);

	return deps.db.query<CellFindRow>(sql, [
		params.include_deleted === true,
		params.kind ?? null,
		params.ref ?? null,
		params.created_by ?? null,
		params.path_prefix ?? null,
		...cell_caller_params(params.caller),
		params.limit ?? null,
		// an empty list names no cell (matches nothing), as on the Rust spine
		params.ids ?? null,
		params.visibility ?? null,
		params.root_id ?? null,
		params.parent_id ?? null,
		params.data_bytes_max,
		...(after != null ? [after.micros, after.id] : [])
	]);
};

/** Where `query_cell_find` binds the caller. */
const FIND_CALLER_PARAMS: CellCallerSqlParams = { is_admin: '$6', actor_id: '$7' };

const find_projection = (order_by: CellFindOrderBy): string =>
	`${cell_row_projection('c')}, ${cell_access_sql('c', FIND_CALLER_PARAMS)} AS access, ${find_page_key_micros_sql(cell_find_key_sql(order_by))} AS page_micros`;

/**
 * The filters of both `query_cell_find` statements, each off when its parameter is NULL.
 * `starts_with` rather than `LIKE`, so a `%` or `_` in the prefix is literal.
 */
const FIND_FILTERS_SQL = `	   AND ($2::text IS NULL OR c.kind = $2::text)
	   AND ($12::text IS NULL OR c.visibility = $12::text)
	   AND ($3::text IS NULL OR c.refs @> ARRAY[$3]::text[])
	   AND ($4::uuid IS NULL OR c.created_by = $4)
	   AND ($5::text IS NULL OR starts_with(c.path, $5))
	   AND ($11::uuid[] IS NULL OR c.id = ANY($11))
	   AND ($13::uuid IS NULL OR c.root_id = $13)
	   AND ($14::uuid IS NULL OR c.parent_id = $14)`;

/**
 * A `query_cell_find` statement over the cells `where` admits. The filters, the cursor and
 * the limit choose the ids, and the walk of `cell_page_within_sql` reads the cells.
 */
const find_sql = (
	order_by: CellFindOrderBy,
	order_direction: FindPageDirection,
	has_after: boolean,
	where: string
): string => {
	const key = cell_find_key_sql(order_by);
	const after = has_after
		? `\n\t   AND ${find_page_key_after_sql(key, 'c.id', 16, 17, 'uuid', order_direction)}`
		: '';
	return cell_page_within_sql(
		caller_role_grants_cte('$8', '$9'),
		`SELECT row_number() OVER (ORDER BY ${find_page_key_order_sql('p.key', 'p.id', order_direction)}) AS n, p.id
	   FROM (
	 SELECT c.id, ${key} AS key FROM cell c
	 WHERE ${where}${after}
	 ORDER BY ${find_page_key_order_sql(key, 'c.id', order_direction)}
	 LIMIT $10
	   ) p`,
		find_projection(order_by),
		'$15'
	);
};

/** The `query_cell_find` statement for every cell the caller may view. */
const build_general_sql = (
	order_by: CellFindOrderBy,
	order_direction: FindPageDirection,
	has_after: boolean
): string =>
	find_sql(
		order_by,
		order_direction,
		has_after,
		`($1::bool OR c.deleted_at IS NULL)
${FIND_FILTERS_SQL}
	   AND ${can_view_cell_sql('c', FIND_CALLER_PARAMS)}`
	);

/**
 * The `query_cell_find` statement for `shared_with_caller_only`. The filter doesn't read
 * the admin flag (`$6`). The `access` column does, so an admin's rows read `'manage'`.
 */
const build_shared_with_sql = (
	order_by: CellFindOrderBy,
	order_direction: FindPageDirection,
	has_after: boolean
): string =>
	find_sql(
		order_by,
		order_direction,
		has_after,
		`($1::bool OR c.deleted_at IS NULL)
${FIND_FILTERS_SQL}
	   AND ${cell_shared_with_caller_sql('c', '$7')}`
	);

/**
 * The sort field of a cell find. `updated_at` is the last content write, a field or item
 * write included, and falls back to `created_at` while the cell has none.
 */
export type CellFindOrderBy = 'created_at' | 'updated_at';

/** A cell with the caller's level on it, and its position in the page's order in microseconds, for the cursor. */
export interface CellFindRow extends CellRow {
	access: CellAccess;
	page_micros: string;
	/**
	 * The next of the at most `limit` cells this read matched, given or left out for
	 * `data_bytes_max`. `null` on the last of them, even when `limit` cut the read: ask
	 * for one row more to see past it. For the server alone: `to_cell_json` leaves it out.
	 */
	page_next_id: Uuid | null;
}

export interface CellFindParams {
	kind?: string;
	/**
	 * Narrows what the caller may view, never widens it. `'public'` leaves out an
	 * actor's own private cells.
	 */
	visibility?: CellVisibility;
	/** Cells whose `refs` hold this hash. */
	ref?: FactHash;
	created_by?: Uuid;
	/** Cells whose `path` starts with this, taken literally: `%` and `_` are no wildcards. */
	path_prefix?: string;
	/** Every cell under this root, at any depth, without the root itself. */
	root_id?: Uuid;
	/** The direct children of this cell. */
	parent_id?: Uuid;
	/**
	 * Cells with one of these ids. One the caller can't view is left out, and the
	 * rows come in the find's order, not this one's. An empty list matches nothing.
	 */
	ids?: Array<Uuid>;
	/** Who is reading. Build a request's with `cell_caller_from_auth`. */
	caller: CellCaller;
	/**
	 * Only cells the caller doesn't own that a `cell_grant` names them on. Being an admin
	 * adds none. Any caller but an `actor`, the unrestricted one included, gets nothing.
	 */
	shared_with_caller_only?: boolean;
	/** @default 'created_at' */
	order_by?: CellFindOrderBy;
	/** @default 'desc' */
	order_direction?: FindPageDirection;
	/**
	 * `null` or omitted reads every match, up to `data_bytes_max`. Pass a limit where many
	 * can match: each cell kept scans them all again.
	 */
	limit?: number | null;
	/**
	 * The most `data` the page holds, in bytes of jsonb text (`query_cell_data_bytes`). The
	 * first cell is given whatever its size. A `cell_find` passes `CELL_FIND_DATA_BYTES_MAX`.
	 */
	data_bytes_max: number;
	/** Reads only the rows after this position, which must come from the same order. */
	after?: FindPagePosition | null;
	/** @default false */
	include_deleted?: boolean;
}

/**
 * The fact hashes in a cell's `data`, deduped and sorted, or `null` when there are none.
 *
 * Only a string that is a fact hash and nothing else counts (`is_fact_hash`), at any depth. A
 * hash inside a longer string, or in an object key, doesn't.
 *
 * Refs decide which facts a cell serves and which a write must hold, so this has to match the
 * Rust twin exactly (`fuz_cell`'s `extract_refs`).
 */
export const derive_cell_refs = (data: Json): Array<FactHash> | null => {
	const found: Set<FactHash> = new Set();
	collect_cell_refs(data, found);
	// `null` and not `[]`, which would put every cell in the partial index `idx_cell_refs`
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
