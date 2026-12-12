/**
 * Wire schemas for the cell review record — a content revision, a review
 * verdict and its reason, a staged proposal and a review decision. A leaf
 * module: the cell, field and item spec modules all carry a `proposal` on a
 * staged write's output, so these schemas import none of them.
 *
 * Twin of the Rust `fuz_cell` proposal and decision wire types.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	loose_object,
	max_value,
	min_value,
	nullable,
	number,
	object,
	literals,
	pipe,
	safe_integer,
	string,
	transform,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { bounded_string, Timestamp, Uuid } from '../primitive_schemas.ts';

/**
 * The largest `cell.revision` or `cell_proposal.revision` — the columns are
 * PostgreSQL `integer`s, so a wire revision past it names none (twin of the
 * Rust `CELL_REVISION_MAX`, `i32::MAX`).
 */
export const CELL_REVISION_MAX = 2_147_483_647;

/**
 * A content revision on the wire — `cell.revision` (the content version),
 * `cell_proposal.revision` (the amendment count) and what a decision was
 * made on: an integer from `0` to `CELL_REVISION_MAX`. Twin of the Rust
 * `CellRevision`.
 */
export const CellRevision = pipe(number, safe_integer, min_value(0), max_value(CELL_REVISION_MAX));
export type CellRevision = Infer<typeof CellRevision>;

/**
 * A reviewer's verdict — `cell_review` and `cell_proposal_review` input, and
 * `cell_review_decision.verdict`.
 */
export const CellReviewVerdict = literals(['admit', 'reject']);
export type CellReviewVerdict = Infer<typeof CellReviewVerdict>;

/** The longest review `reason`, in UTF-16 code units (twin of the Rust `CELL_REVIEW_REASON_LENGTH_MAX`). */
export const CELL_REVIEW_REASON_LENGTH_MAX = 2000;

/**
 * A reviewer's reason, as recorded: at most `CELL_REVIEW_REASON_LENGTH_MAX`
 * units as sent, then trimmed, and an empty one recorded as `null`. Twin of
 * the Rust `CellReviewReason`.
 */
export const CellReviewReason = pipe(
	bounded_string({ max: CELL_REVIEW_REASON_LENGTH_MAX }),
	transform((s: string): string | null => {
		const trimmed = s.trim();
		return trimmed === '' ? null : trimmed;
	})
);
export type CellReviewReason = Infer<typeof CellReviewReason>;

/**
 * The most ops one proposal holds — the next staging refuses 409
 * `cell_proposal_ops_limit` (twin of the Rust `CELL_PROPOSAL_OPS_MAX`).
 */
export const CELL_PROPOSAL_OPS_MAX = 100;

/** The content verbs a proposal stages, by method name. */
export const CellProposalOpName = literals([
	'cell_update',
	'cell_field_set',
	'cell_field_delete',
	'cell_item_insert',
	'cell_item_delete',
	'cell_item_move'
]);
export type CellProposalOpName = Infer<typeof CellProposalOpName>;

/**
 * One staged content write: the verb, and its validated input without
 * `acting` and without the target cell's id (`cell_id`, `source_id`,
 * `parent_id`) — the proposal names the cell. A staged `cell_update` holds
 * `{data}` alone (a `path` write is admin-only and never staged, and a
 * `visibility` change applies at once). Loose here; the apply re-validates
 * each input with its verb's own input schema.
 */
export const CellProposalOpJson = object({
	op: CellProposalOpName,
	input: loose_object({})
});
export type CellProposalOpJson = Infer<typeof CellProposalOpJson>;

/** A proposal's lifecycle — `open` until reviewed or withdrawn. */
export const CellProposalState = literals(['open', 'applied', 'rejected', 'withdrawn']);
export type CellProposalState = Infer<typeof CellProposalState>;

/** Wire form for a `cell_proposal` row. */
export const CellProposalJson = object({
	id: Uuid,
	cell_id: Uuid,
	root_id: meta(Uuid, { description: "The cell's governing root, whose reviewers decide it." }),
	created_by: meta(Uuid, { description: 'The actor that staged it — its author.' }),
	base_revision: meta(CellRevision, {
		description:
			"The cell's `revision` when the proposal opened; admitting it needs the cell still there."
	}),
	revision: meta(CellRevision, {
		description:
			'The amendment count — `0` when opened, `+ 1` per staged write after. A review names it (`expected_revision`).'
	}),
	ops: array(CellProposalOpJson),
	state: CellProposalState,
	created_at: Timestamp,
	updated_at: nullable(Timestamp)
});
export type CellProposalJson = Infer<typeof CellProposalJson>;

/** Wire form for a `cell_review_decision` row. */
export const CellReviewDecisionJson = object({
	id: Uuid,
	cell_id: Uuid,
	proposal_id: meta(nullable(Uuid), {
		description: "The proposal decided; `null` for a decision on the cell's own create review."
	}),
	decided_by: meta(nullable(Uuid), {
		description:
			"The reviewer's actor — shown only to a reviewer of the cell's root (or a global admin); `null` to the cell's owner and a proposal's author."
	}),
	verdict: CellReviewVerdict,
	reason: nullable(string),
	decided_revision: meta(CellRevision, {
		description:
			"What the verdict was made on — the cell's `revision` (create review) or the proposal's."
	}),
	created_at: Timestamp
});
export type CellReviewDecisionJson = Infer<typeof CellReviewDecisionJson>;
