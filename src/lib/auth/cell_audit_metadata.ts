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
	number,
	optional,
	pipe,
	safe_integer,
	string,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { Uuid } from '../primitive_schemas.ts';

/**
 * Shared metadata envelope for cell mutations. `kind` and `path` are
 * captured at emit-time so the audit-log viewer can show useful context
 * for soft-deleted rows even after the cell snapshot is gone. Relation
 * membership is tracked independently via the `cell_member_*` /
 * `cell_field_*` per-row audit events.
 *
 * Loose object: per-kind handlers may extend the metadata without spec
 * churn.
 */
export const CellAuditMetadata = loose_object({
	cell_id: Uuid,
	kind: optional(string),
	path: optional(string)
});
export type CellAuditMetadata = Infer<typeof CellAuditMetadata>;

/**
 * Metadata envelope for `cell_clone`.
 *
 * `source_id` and `new_id` capture the source → clone edge. `deep` flags
 * whether members were walked. `member_count` reports the number of
 * member cells actually cloned (post-skip). `kind` is captured at emit-time so
 * an operator can filter the audit log by source shape (e.g., "every
 * collection clone").
 *
 * No skipped-member count is recorded: surfacing how many members the
 * caller couldn't view would leak the source's hidden-member count to the
 * cloner (who owns — and can audit — the clone). Non-viewable members are
 * dropped silently, as every relation read drops a target the caller can't
 * view.
 */
export const CellCloneAuditMetadata = loose_object({
	source_id: Uuid,
	new_id: Uuid,
	deep: boolean,
	member_count: pipe(number, safe_integer, min_value(0)),
	kind: optional(string)
});
export type CellCloneAuditMetadata = Infer<typeof CellCloneAuditMetadata>;
