/**
 * Audit metadata schemas of `cell_field_set` and `cell_field_remove`, registered
 * through `cell_audit_events`.
 *
 * @module
 */

import { loose_object, optional, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { Uuid } from '../primitive_schemas.ts';

/**
 * Metadata of `cell_field_set`, written on every set: a new field, a re-point, and a
 * repeat of the same set alike, with nothing to tell them apart.
 */
export const CellFieldSetAuditMetadata = loose_object({
	source_id: Uuid,
	name: string,
	target_id: Uuid
});
export type CellFieldSetAuditMetadata = Infer<typeof CellFieldSetAuditMetadata>;

/**
 * Metadata envelope for `cell_field_remove`. `target_id` is the removed
 * edge's target; the event is written only when a field was removed, always with
 * its target.
 */
export const CellFieldRemoveAuditMetadata = loose_object({
	source_id: Uuid,
	name: string,
	target_id: optional(Uuid)
});
export type CellFieldRemoveAuditMetadata = Infer<typeof CellFieldRemoveAuditMetadata>;
