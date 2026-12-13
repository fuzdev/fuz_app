/**
 * Audit-log metadata schemas for the cell layer's mutation events.
 *
 * Apps register these via `extra_events:` on `create_audit_log_config`
 * alongside any app-defined event types.
 *
 * @module
 */

import {
	boolean,
	loose_object,
	min_value,
	nullable,
	number,
	optional,
	pipe,
	safe_integer,
	string,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { Uuid } from '../primitive_schemas.ts';
import { CellPolicy, CellReviewState } from './cell_action_specs.ts';
import { CellProposalState, CellReviewVerdict, CellRevision } from './cell_proposal_schema.ts';

/**
 * `proposal_id` on a content write's audit row — present only when the
 * write was staged for review (the proposal it opened or amended), absent
 * on a write applied directly. Shared by `CellAuditMetadata`
 * (`cell_update`) and the field and item write envelopes.
 */
export const CellStagedProposalId = optional(Uuid);

/**
 * Shared metadata envelope for cell mutations. `kind` and `path` are
 * captured at emit-time so the audit-log viewer can show useful context
 * for soft-deleted rows even after the cell snapshot is gone. Relation
 * membership is tracked independently via the `cell_item_*` /
 * `cell_field_*` per-row audit events. `proposal_id` marks a `cell_update`
 * staged for review.
 *
 * Loose object: per-kind handlers may extend the metadata without spec
 * churn.
 */
export const CellAuditMetadata = loose_object({
	cell_id: Uuid,
	kind: optional(string),
	path: optional(string),
	proposal_id: CellStagedProposalId
});
export type CellAuditMetadata = Infer<typeof CellAuditMetadata>;

/**
 * Metadata envelope for `cell_clone`.
 *
 * `source_id` and `new_id` capture the parent → clone edge. `deep` flags
 * whether children were walked. `item_count` reports the number of
 * children actually cloned (post-skip). `kind` is captured at emit-time so
 * an operator can filter the audit log by source shape (e.g., "every
 * collection clone").
 *
 * No skipped-child count is recorded: surfacing how many children the
 * caller couldn't view would leak the source's hidden-child count to the
 * cloner (who owns — and can audit — the clone). Non-viewable children are
 * dropped silently, as every relation read drops a target the caller can't
 * view.
 */
export const CellCloneAuditMetadata = loose_object({
	source_id: Uuid,
	new_id: Uuid,
	deep: boolean,
	item_count: pipe(number, safe_integer, min_value(0)),
	kind: optional(string)
});
export type CellCloneAuditMetadata = Infer<typeof CellCloneAuditMetadata>;

/**
 * Metadata envelope for `cell_review`. `cell_id` is the reviewed
 * contribution; `root_id` its governing root (whose review authority gated
 * the call); `verdict` the decision recorded, `decision_id` its
 * `cell_review_decision` row; `revision` the revision it was decided on;
 * `review_state` the outcome the cell's decisions add up to after it.
 */
export const CellReviewAuditMetadata = loose_object({
	cell_id: Uuid,
	root_id: Uuid,
	verdict: CellReviewVerdict,
	decision_id: Uuid,
	revision: CellRevision,
	review_state: CellReviewState
});
export type CellReviewAuditMetadata = Infer<typeof CellReviewAuditMetadata>;

/**
 * Metadata envelope for `cell_proposal_review`. `proposal_id` and `cell_id`
 * name the proposal and its cell, `root_id` the governing root; `verdict`
 * the decision recorded, `decision_id` its row; `revision` the proposal
 * revision decided on; `state` the proposal's state after it (`applied`,
 * `rejected`, or `open` while the decisions add up to pending).
 */
export const CellProposalReviewAuditMetadata = loose_object({
	proposal_id: Uuid,
	cell_id: Uuid,
	root_id: Uuid,
	verdict: CellReviewVerdict,
	decision_id: Uuid,
	revision: CellRevision,
	state: CellProposalState
});
export type CellProposalReviewAuditMetadata = Infer<typeof CellProposalReviewAuditMetadata>;

/** Metadata envelope for `cell_proposal_withdraw`. */
export const CellProposalWithdrawAuditMetadata = loose_object({
	proposal_id: Uuid,
	cell_id: Uuid
});
export type CellProposalWithdrawAuditMetadata = Infer<typeof CellProposalWithdrawAuditMetadata>;

/**
 * Metadata envelope for `cell_policy_set`. `cell_id` is the root; `policy` is
 * the policy written (`null` when cleared) and `previous_policy` the one it
 * replaced, so the audit trail carries every policy a root has had.
 */
export const CellPolicySetAuditMetadata = loose_object({
	cell_id: Uuid,
	policy: nullable(CellPolicy),
	previous_policy: nullable(CellPolicy)
});
export type CellPolicySetAuditMetadata = Infer<typeof CellPolicySetAuditMetadata>;
