/**
 * Audit-log metadata schemas for `cell_member_insert` / `_move` / `_remove`.
 *
 * IDs only (positions are opaque text, not user-derived; safe to log).
 * Apps register these via `extra_events:` on `create_audit_log_config`.
 *
 * @module
 */

import { loose_object, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { Uuid } from '../primitive_schemas.ts';

/** Metadata envelope for `cell_member_insert`. */
export const CellMemberInsertAuditMetadata = loose_object({
	list_id: Uuid,
	position: string,
	member_id: Uuid
});
export type CellMemberInsertAuditMetadata = Infer<typeof CellMemberInsertAuditMetadata>;

/**
 * Metadata envelope for `cell_member_move`. Carries both old and new
 * position so the audit trail shows the reorder without a join back to
 * the live row.
 */
export const CellMemberMoveAuditMetadata = loose_object({
	list_id: Uuid,
	position_old: string,
	position_new: string
});
export type CellMemberMoveAuditMetadata = Infer<typeof CellMemberMoveAuditMetadata>;

/**
 * Metadata envelope for `cell_member_remove`, written only when a member was
 * removed. `member_id` is the removed member's cell, so the cell's audit
 * timeline finds the removal.
 */
export const CellMemberRemoveAuditMetadata = loose_object({
	list_id: Uuid,
	position: string,
	member_id: Uuid
});
export type CellMemberRemoveAuditMetadata = Infer<typeof CellMemberRemoveAuditMetadata>;
