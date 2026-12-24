/**
 * The `cell_audit_find` spec: a cell's audit timeline, the events whose metadata
 * names the cell, newest first. A `cell_item_move` names only the list, so it isn't
 * on the item's timeline.
 *
 * The output carries no cursor. Page on with the last event's `seq` as `seq_before`:
 * a page shorter than `limit` is the last. A walk is not a snapshot: a row whose
 * transaction commits after a page covering its `seq` was read is missed by that walk
 * and appears on the next walk from the top.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	integer,
	max_value,
	min_value,
	nullable,
	number,
	object,
	optional,
	pipe,
	safe_integer,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActingActor, Timestamp, Uuid } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { AuditEventTypeName, AuditOutcome } from './audit_log_schema.ts';

/**
 * A cell audit event on the wire. Narrower than `AuditLogEventJson`: it leaves out the
 * metadata, the `ip`, and the account and target ids, which the admin audit verbs carry.
 */
export const CellAuditEventJson = object({
	id: Uuid,
	seq: pipe(number, safe_integer),
	event_type: AuditEventTypeName,
	outcome: AuditOutcome,
	actor_id: nullable(Uuid),
	created_at: Timestamp
});
export type CellAuditEventJson = Infer<typeof CellAuditEventJson>;

/** The page size `cell_audit_find` returns when the input gives no `limit`. */
export const CELL_AUDIT_FIND_LIMIT_DEFAULT = 50;

/** The largest `limit` `cell_audit_find` accepts. */
export const CELL_AUDIT_FIND_LIMIT_MAX = 200;

export const CellAuditFindInput = object({
	cell_id: meta(Uuid, {
		id_access: { kind: 'admin', gate: 'field' },
		description: 'Cell whose audit trail to fetch.'
	}),
	seq_before: meta(optional(pipe(number, safe_integer, min_value(1))), {
		description:
			'Exclusive cursor: return only events with `seq` below this. Page on with the last event of the previous page.'
	}),
	limit: meta(optional(pipe(number, integer, min_value(1), max_value(CELL_AUDIT_FIND_LIMIT_MAX))), {
		description: `Max events to return (default ${CELL_AUDIT_FIND_LIMIT_DEFAULT}, max ${CELL_AUDIT_FIND_LIMIT_MAX}).`
	}),
	acting: ActingActor
});
export type CellAuditFindInput = Infer<typeof CellAuditFindInput>;

export const CellAuditFindOutput = object({
	events: array(CellAuditEventJson)
});
export type CellAuditFindOutput = Infer<typeof CellAuditFindOutput>;

export const cell_audit_find_action_spec = {
	method: 'cell_audit_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CellAuditFindInput,
	output: CellAuditFindOutput,
	async: true,
	// a read, but one caller can page through the whole history
	rate_limit: 'account',
	description:
		'List a page of the audit events referencing the cell on any of `cell_id`, `source_id`, `original_id`, `list_id`, `item_id`, `target_id`, or `new_id` metadata keys, newest first; `seq_before` pages back. Global admin only — the timeline reveals who touched the cell, so everyone else, the owner of the cell included, gets the 404 a missing id gets. An admin gets that 404 for a missing or deleted cell.'
} satisfies RequestResponseActionSpec;

/** Registry export to compose into `all_cell_action_specs`. */
export const all_cell_audit_action_specs = [cell_audit_find_action_spec] as const;
