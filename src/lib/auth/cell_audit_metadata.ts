/**
 * Audit metadata schemas of the generic cell verbs, registered through
 * `cell_audit_events`.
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
 * Metadata of `cell_create`, `cell_update`, and `cell_delete`. `kind` and `path` are
 * copied from the cell, after the change for an update, so the log shows them after the
 * cell is deleted. Each is absent when null. Field and member writes have events of their
 * own.
 */
export const CellAuditMetadata = loose_object({
	cell_id: Uuid,
	kind: optional(string),
	path: optional(string)
});
export type CellAuditMetadata = Infer<typeof CellAuditMetadata>;

/**
 * Metadata of `cell_clone`, the one event a clone writes: the cells, fields, and
 * members it copies emit none of their own.
 *
 * `member_count` is how many member cells were copied, so it is `0` for a shallow
 * clone, which shares the source's. `kind` is the source's, absent when null. Nothing
 * records the members left out because the caller can't view them.
 */
export const CellCloneAuditMetadata = loose_object({
	source_id: Uuid,
	new_id: Uuid,
	deep: boolean,
	member_count: pipe(number, safe_integer, min_value(0)),
	kind: optional(string)
});
export type CellCloneAuditMetadata = Infer<typeof CellCloneAuditMetadata>;
