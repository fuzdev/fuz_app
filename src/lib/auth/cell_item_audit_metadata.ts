/**
 * Audit-log metadata schemas for `cell_item_insert`, `cell_item_move` and
 * `cell_item_remove`: ids and positions. A client chooses its positions, within
 * the grammar of `CellItemPosition`.
 *
 * @module
 */

import { loose_object, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { Uuid } from '../primitive_schemas.ts';

export const CellItemInsertAuditMetadata = loose_object({
	list_id: Uuid,
	position: string,
	item_id: Uuid
});
export type CellItemInsertAuditMetadata = Infer<typeof CellItemInsertAuditMetadata>;

/**
 * Metadata envelope for `cell_item_move`. It has no `item_id`, so the audit
 * timeline of the item's cell doesn't show the move, only the list's does.
 */
export const CellItemMoveAuditMetadata = loose_object({
	list_id: Uuid,
	position_old: string,
	position_new: string
});
export type CellItemMoveAuditMetadata = Infer<typeof CellItemMoveAuditMetadata>;

/**
 * Metadata envelope for `cell_item_remove`, written only when an item was
 * removed. `item_id` is the removed item's cell, so the cell's audit
 * timeline finds the removal.
 */
export const CellItemRemoveAuditMetadata = loose_object({
	list_id: Uuid,
	position: string,
	item_id: Uuid
});
export type CellItemRemoveAuditMetadata = Infer<typeof CellItemRemoveAuditMetadata>;
