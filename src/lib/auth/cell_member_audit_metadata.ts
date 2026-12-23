/**
 * Audit-log metadata schemas for `cell_member_insert`, `cell_member_move` and
 * `cell_member_remove`: ids and positions. A client chooses its positions, within
 * the grammar of `CellMemberPosition`.
 *
 * @module
 */

import { loose_object, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { Uuid } from '../primitive_schemas.ts';

export const CellMemberInsertAuditMetadata = loose_object({
	list_id: Uuid,
	position: string,
	member_id: Uuid
});
export type CellMemberInsertAuditMetadata = Infer<typeof CellMemberInsertAuditMetadata>;

/**
 * Metadata envelope for `cell_member_move`. It has no `member_id`, so the audit
 * timeline of the member's cell doesn't show the move, only the list's does.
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
