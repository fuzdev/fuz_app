/**
 * Audit-log metadata schemas for `cell_field_set` / `cell_field_remove`.
 *
 * IDs only — same discipline as the cell + cell_grant envelopes (audit
 * logs store references, not denormalized strings). Apps register these
 * via `extra_events:` on `create_audit_log_config`.
 *
 * @module
 */

import { loose_object, optional, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { Uuid } from '../primitive_schemas.ts';

/**
 * Metadata envelope for `cell_field_set`. Emitted on every successful
 * create OR update path (UPSERT on `(source_id, name)`); the audit
 * reader correlates create-vs-update via repeated `(source_id, name)`
 * if needed.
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
