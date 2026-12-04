/**
 * Raw queries against the `cell_review_decision` table — the append-only
 * record of review verdicts (`db/cell_ddl.ts` documents the table). Nothing
 * here updates or deletes a row; the FK cascades from `cell` and
 * `cell_proposal` are the only removal.
 *
 * @module
 */

import type { QueryDeps } from './query_deps.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { assert_row } from './assert_row.ts';
import { columns_sql, iso8601_timestamp_expr, qualify_columns } from './sql_columns.ts';
import type { CellReviewVerdictValue } from './cell_review.ts';

/** Row shape returned by `cell_review_decision` SELECTs. */
export interface CellReviewDecisionRow {
	id: Uuid;
	cell_id: Uuid;
	/** `null` for a decision on the cell's own create review. */
	proposal_id: Uuid | null;
	decided_by: Uuid;
	verdict: CellReviewVerdictValue;
	reason: string | null;
	/** The cell's `revision` (create review) or the proposal's (proposal review) decided on. */
	decided_revision: number;
	created_at: string;
}

/**
 * The full `cell_review_decision` column set, named explicitly so a row read
 * fails loud on schema drift. Keep in sync with `CellReviewDecisionRow` and
 * the DDL in `db/cell_ddl.ts`; twin of the Rust `fuz_cell` decision columns.
 */
export const CELL_REVIEW_DECISION_COLUMNS = [
	'id',
	'cell_id',
	'proposal_id',
	'decided_by',
	'verdict',
	'reason',
	'decided_revision',
	'created_at'
] as const satisfies ReadonlyArray<keyof CellReviewDecisionRow>;

const cell_review_decision_expr = iso8601_timestamp_expr(CELL_REVIEW_DECISION_COLUMNS, [
	'created_at'
]);

/** Input for `query_cell_review_decision_create`. */
export interface CellReviewDecisionCreateQueryInput {
	cell_id: Uuid;
	proposal_id: Uuid | null;
	decided_by: Uuid;
	verdict: CellReviewVerdictValue;
	reason: string | null;
	decided_revision: number;
}

/**
 * Record a review decision, stamped `created_at = clock_timestamp()` — the
 * time of the insert, not of its transaction's start (`NOW()`) — so a new
 * decision sorts after every earlier one in `(created_at, id)` order, the
 * order `cell_review_list` reads. Decisions on one target are serialized by
 * the cell row lock the reviewing transaction takes first, so clock order is
 * lock order: a decision whose transaction began earlier but waited on the
 * lock still sorts after the one it waited for. A clock too coarse to tell
 * two inserts apart (PGlite's) ties them, and `id` then orders the tie
 * arbitrarily — so an outcome never reads the new decision's place off this
 * order: `query_cell_review_decisions_ending_with` puts it last.
 *
 * @param deps - query deps (in the reviewing transaction)
 * @param input - the target, the reviewer, the verdict and what it was made on
 * @returns the inserted row
 * @mutates `cell_review_decision` - inserts one row
 */
export const query_cell_review_decision_create = async (
	deps: QueryDeps,
	input: CellReviewDecisionCreateQueryInput
): Promise<CellReviewDecisionRow> => {
	const row = await deps.db.query_one<CellReviewDecisionRow>(
		`INSERT INTO cell_review_decision
		   (cell_id, proposal_id, decided_by, verdict, reason, decided_revision, created_at)
		 VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
		 RETURNING ${columns_sql(CELL_REVIEW_DECISION_COLUMNS, cell_review_decision_expr(''))}`,
		[
			input.cell_id,
			input.proposal_id,
			input.decided_by,
			input.verdict,
			input.reason,
			input.decided_revision
		]
	);
	return assert_row(row, 'INSERT INTO cell_review_decision');
};

/**
 * A review target's decisions at one revision, oldest first — what an
 * outcome is computed from (`cell_review_outcome`): a decision made on an
 * earlier revision of the target decided content that is no longer there,
 * so it counts toward nothing. `proposal_id` `null` reads the cell's own
 * create-review decisions.
 *
 * @param deps - query deps
 * @param cell_id - the cell
 * @param proposal_id - the proposal, or `null` for the create review
 * @param decided_revision - the target's current revision (the cell's, or the proposal's)
 * @returns the decisions at that revision, oldest first
 */
export const query_cell_review_decisions_for_target = async (
	deps: QueryDeps,
	cell_id: Uuid,
	proposal_id: Uuid | null,
	decided_revision: number
): Promise<Array<CellReviewDecisionRow>> =>
	deps.db.query<CellReviewDecisionRow>(
		`SELECT ${qualify_columns(CELL_REVIEW_DECISION_COLUMNS, 'd', cell_review_decision_expr('d'))}
		 FROM cell_review_decision d
		 WHERE d.cell_id = $1
		   AND (($2::uuid IS NULL AND d.proposal_id IS NULL) OR d.proposal_id = $2::uuid)
		   AND d.decided_revision = $3
		 ORDER BY d.created_at ASC, d.id ASC`,
		[cell_id, proposal_id, decided_revision]
	);

/**
 * The decisions an outcome is computed from, after `decision` was recorded:
 * its target's decisions at its revision (`query_cell_review_decisions_for_target`),
 * oldest first, with `decision` itself last whatever the clock gave it.
 *
 * @param deps - query deps (in the reviewing transaction)
 * @param decision - the decision just recorded
 * @returns the target's decisions at `decision.decided_revision`, `decision` last
 */
export const query_cell_review_decisions_ending_with = async (
	deps: QueryDeps,
	decision: CellReviewDecisionRow
): Promise<Array<CellReviewDecisionRow>> => {
	const rows = await query_cell_review_decisions_for_target(
		deps,
		decision.cell_id,
		decision.proposal_id,
		decision.decided_revision
	);
	return [...rows.filter((row) => row.id !== decision.id), decision];
};

/** Options for `query_cell_review_decision_list`. */
export interface CellReviewDecisionListQueryOptions {
	/**
	 * Restrict to decisions on proposals this actor authored — a proposal
	 * author's view; `null` lists every decision on the cell.
	 */
	proposal_author: Uuid | null;
	limit: number;
	offset?: number;
}

/**
 * A cell's decisions, newest first — `cell_review_list`'s page.
 *
 * @param deps - query deps
 * @param cell_id - the cell
 * @param options - the author restriction and the page
 * @returns the page of rows
 */
export const query_cell_review_decision_list = async (
	deps: QueryDeps,
	cell_id: Uuid,
	options: CellReviewDecisionListQueryOptions
): Promise<Array<CellReviewDecisionRow>> =>
	deps.db.query<CellReviewDecisionRow>(
		`SELECT ${qualify_columns(CELL_REVIEW_DECISION_COLUMNS, 'd', cell_review_decision_expr('d'))}
		 FROM cell_review_decision d
		 WHERE d.cell_id = $1
		   AND ($2::uuid IS NULL OR EXISTS (
		     SELECT 1 FROM cell_proposal p WHERE p.id = d.proposal_id AND p.created_by = $2::uuid
		   ))
		 ORDER BY d.created_at DESC, d.id DESC
		 LIMIT $3 OFFSET $4`,
		[cell_id, options.proposal_author, options.limit, options.offset ?? 0]
	);
