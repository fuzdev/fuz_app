/**
 * Raw queries against the `cell_proposal` table — content writes staged for
 * review (`db/cell_ddl.ts` documents the table).
 *
 * Convention: `deps: QueryDeps` first, no audit side effects, mutations
 * return the affected row (or `null` for not-found). The staging and review
 * writers lock the cell row first (`query_cell_lock_for_write`), then the
 * proposal row: the one order every proposal writer takes.
 *
 * @module
 */

import type { Json } from '@fuzdev/fuz_util/json.ts';

import type { QueryDeps } from './query_deps.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { assert_row } from './assert_row.ts';
import { columns_sql, iso8601_timestamp_expr, qualify_columns } from './sql_columns.ts';
import { caller_role_grants_cte, cell_viewer_params, type CellViewer } from './cell_view_sql.ts';

/** `cell_proposal.state` — open, or how it ended. */
export type CellProposalStateValue = 'open' | 'applied' | 'rejected' | 'withdrawn';

/** `cell_proposal.state` for a proposal still taking amendments and awaiting review. */
export const CELL_PROPOSAL_OPEN = 'open';

/** Row shape returned by `cell_proposal` SELECTs. */
export interface CellProposalRow {
	id: Uuid;
	cell_id: Uuid;
	root_id: Uuid;
	created_by: Uuid;
	base_revision: number;
	revision: number;
	/** The staged ops, oldest first — `CellProposalOp`s, validated when staged. */
	ops: Array<Json>;
	state: CellProposalStateValue;
	created_at: string;
	updated_at: string | null;
}

/**
 * The full `cell_proposal` column set, named explicitly so a row read fails
 * loud on schema drift. Keep in sync with `CellProposalRow` and the DDL in
 * `db/cell_ddl.ts`; twin of the Rust `fuz_cell` proposal columns.
 */
export const CELL_PROPOSAL_COLUMNS = [
	'id',
	'cell_id',
	'root_id',
	'created_by',
	'base_revision',
	'revision',
	'ops',
	'state',
	'created_at',
	'updated_at'
] as const satisfies ReadonlyArray<keyof CellProposalRow>;

const cell_proposal_expr = iso8601_timestamp_expr(CELL_PROPOSAL_COLUMNS, [
	'created_at',
	'updated_at'
]);

const CELL_PROPOSAL_SELECT = columns_sql(CELL_PROPOSAL_COLUMNS, cell_proposal_expr(''));

/**
 * Fetch a proposal by id, whatever its state.
 *
 * @param deps - query deps
 * @param id - proposal id
 * @returns the row, or `null` when none
 */
export const query_cell_proposal_get = async (
	deps: QueryDeps,
	id: Uuid
): Promise<CellProposalRow | null> => {
	const row = await deps.db.query_one<CellProposalRow>(
		`SELECT ${CELL_PROPOSAL_SELECT} FROM cell_proposal WHERE id = $1`,
		[id]
	);
	return row ?? null;
};

/**
 * Fetch and row-lock a proposal by id (`FOR UPDATE`). The caller holds the
 * proposal's cell row lock already (`query_cell_lock_for_write`).
 *
 * @param deps - query deps (in the writing transaction)
 * @param id - proposal id
 * @returns the row as locked, or `null` when none
 * @mutates `cell_proposal` - row-locks one row until the transaction ends
 */
export const query_cell_proposal_lock = async (
	deps: QueryDeps,
	id: Uuid
): Promise<CellProposalRow | null> => {
	const row = await deps.db.query_one<CellProposalRow>(
		`SELECT ${CELL_PROPOSAL_SELECT} FROM cell_proposal WHERE id = $1 FOR UPDATE`,
		[id]
	);
	return row ?? null;
};

/**
 * Fetch and row-lock an author's open proposal for a cell, if there is one
 * (`idx_cell_proposal_open_unique` holds it to one). The staging read: the
 * caller holds the cell row lock, so two stagings by one author take turns.
 *
 * @param deps - query deps (in the staging transaction)
 * @param cell_id - the cell
 * @param created_by - the author's actor
 * @returns the open proposal as locked, or `null` when none
 * @mutates `cell_proposal` - row-locks one row until the transaction ends
 */
export const query_cell_proposal_lock_open = async (
	deps: QueryDeps,
	cell_id: Uuid,
	created_by: Uuid
): Promise<CellProposalRow | null> => {
	const row = await deps.db.query_one<CellProposalRow>(
		`SELECT ${CELL_PROPOSAL_SELECT} FROM cell_proposal
		 WHERE cell_id = $1 AND created_by = $2 AND state = '${CELL_PROPOSAL_OPEN}'
		 FOR UPDATE`,
		[cell_id, created_by]
	);
	return row ?? null;
};

/** Input for `query_cell_proposal_open`. */
export interface CellProposalOpenQueryInput {
	cell_id: Uuid;
	root_id: Uuid;
	created_by: Uuid;
	base_revision: number;
	op: Json;
}

/**
 * Open a proposal holding its first op, at `revision` `0`.
 *
 * @param deps - query deps
 * @param input - the cell, its root, the author, the cell's revision, the op
 * @returns the inserted row
 * @mutates `cell_proposal` - inserts one row
 */
export const query_cell_proposal_open = async (
	deps: QueryDeps,
	input: CellProposalOpenQueryInput
): Promise<CellProposalRow> => {
	const row = await deps.db.query_one<CellProposalRow>(
		`INSERT INTO cell_proposal (cell_id, root_id, created_by, base_revision, ops, state)
		 VALUES ($1, $2, $3, $4, $5::jsonb, '${CELL_PROPOSAL_OPEN}')
		 RETURNING ${CELL_PROPOSAL_SELECT}`,
		[
			input.cell_id,
			input.root_id,
			input.created_by,
			input.base_revision,
			JSON.stringify([input.op])
		]
	);
	return assert_row(row, 'INSERT INTO cell_proposal');
};

/**
 * Amend an open proposal: replace its ops (the caller appends to the locked
 * row's) and move its `revision` on by one.
 *
 * @param deps - query deps
 * @param id - proposal id
 * @param ops - the full op list after the amendment
 * @returns the updated row, or `null` when no open proposal matched
 * @mutates `cell_proposal` - updates one row
 */
export const query_cell_proposal_amend = async (
	deps: QueryDeps,
	id: Uuid,
	ops: ReadonlyArray<Json>
): Promise<CellProposalRow | null> => {
	const row = await deps.db.query_one<CellProposalRow>(
		`UPDATE cell_proposal
		 SET ops = $2::jsonb, revision = revision + 1, updated_at = NOW()
		 WHERE id = $1 AND state = '${CELL_PROPOSAL_OPEN}'
		 RETURNING ${CELL_PROPOSAL_SELECT}`,
		[id, JSON.stringify(ops)]
	);
	return row ?? null;
};

/**
 * End an open proposal — `applied`, `rejected` or `withdrawn`. The `WHERE`
 * carries `state = 'open'`, so an ended proposal never moves again, and
 * `created_by` when given (a withdrawal is its author's alone).
 *
 * @param deps - query deps
 * @param id - proposal id
 * @param state - the end state
 * @param options - `created_by` restricts the match to the author's
 * @returns the updated row, or `null` when no open proposal matched
 * @mutates `cell_proposal` - updates one row
 */
export const query_cell_proposal_end = async (
	deps: QueryDeps,
	id: Uuid,
	state: Exclude<CellProposalStateValue, 'open'>,
	options?: { created_by?: Uuid }
): Promise<CellProposalRow | null> => {
	const row = await deps.db.query_one<CellProposalRow>(
		`UPDATE cell_proposal
		 SET state = $2, updated_at = NOW()
		 WHERE id = $1 AND state = '${CELL_PROPOSAL_OPEN}'
		   AND ($3::uuid IS NULL OR created_by = $3::uuid)
		 RETURNING ${CELL_PROPOSAL_SELECT}`,
		[id, state, options?.created_by ?? null]
	);
	return row ?? null;
};

/** Filters for `query_cell_proposal_list`. */
export interface CellProposalListQueryOptions {
	cell_id?: Uuid;
	root_id?: Uuid;
	state: CellProposalStateValue;
	/**
	 * The caller (`cell_viewer_from_auth`): its own proposals (`actor_id`),
	 * and every one under a root it owns or moderates, are listed; `is_admin`
	 * lists all. Its role grants feed the moderator arm.
	 */
	viewer: CellViewer;
	/**
	 * The registry's `RoleRegistry.moderator_roles` — a caller holding one of
	 * them scoped to a root lists the proposals under it. Empty admits no
	 * moderator.
	 */
	moderator_roles: ReadonlyArray<string>;
	limit: number;
	offset?: number;
}

/**
 * List the proposals a caller may see — its own (`created_by`), every one
 * under a live root it reviews (`root_reviewer`: it owns the root's
 * `created_by`, or holds one of `moderator_roles` scoped to the root — a
 * global grant never matches), or, for a global admin, all — on a live cell,
 * oldest first (the review queue's order, `idx_cell_proposal_open_root` for
 * the open queue).
 *
 * @param deps - query deps
 * @param options - filters, the caller, and the page
 * @returns the page of rows
 */
export const query_cell_proposal_list = async (
	deps: QueryDeps,
	options: CellProposalListQueryOptions
): Promise<Array<CellProposalRow>> => {
	const [is_admin, actor_id, role_grant_roles, role_grant_scope_ids] = cell_viewer_params(
		options.viewer
	);
	return deps.db.query<CellProposalRow>(
		`WITH ${caller_role_grants_cte('$8', '$9')}
		 SELECT ${qualify_columns(CELL_PROPOSAL_COLUMNS, 'p', cell_proposal_expr('p'))}
		 FROM cell_proposal p
		 JOIN cell c ON c.id = p.cell_id AND c.deleted_at IS NULL
		 WHERE p.state = $1
		   AND ($2::uuid IS NULL OR p.cell_id = $2::uuid)
		   AND ($3::uuid IS NULL OR p.root_id = $3::uuid)
		   AND ($5::bool OR p.created_by = $4::uuid OR EXISTS (
		     SELECT 1 FROM cell r
		     WHERE r.id = p.root_id AND r.deleted_at IS NULL
		       AND (r.created_by = $4::uuid OR EXISTS (
		         SELECT 1 FROM caller_role_grants m
		         WHERE m.role = ANY($10::text[]) AND m.scope_id = r.id
		       ))
		   ))
		 ORDER BY p.created_at ASC, p.id ASC
		 LIMIT $6 OFFSET $7`,
		[
			options.state,
			options.cell_id ?? null,
			options.root_id ?? null,
			actor_id,
			is_admin,
			options.limit,
			options.offset ?? 0,
			role_grant_roles,
			role_grant_scope_ids,
			options.moderator_roles
		]
	);
};
