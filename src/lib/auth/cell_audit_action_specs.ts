/**
 * `cell_audit_list` RPC — per-cell audit timeline.
 *
 * Returns audit-log rows whose metadata names this cell on any of the
 * `(cell_id, source_id, parent_id, child_id, target_id, new_id)` keys
 * used by the cell-domain event types. Only a global `admin` reads it: the
 * timeline reveals who touched the cell, so it is gated above every cell
 * level, the owner's included. Everyone else gets the `cell_not_found` 404 a
 * missing id gets, as does an admin naming a missing or deleted cell.
 *
 * Read-only; no audit side effect. Returns one page, newest first: at most
 * `limit` events (default `CELL_AUDIT_LIST_LIMIT_DEFAULT`, at most
 * `CELL_AUDIT_LIST_LIMIT_MAX`) with `seq < seq_before` when the cursor is
 * given. The output carries no cursor: the caller pages on with the last
 * event's `seq`, so every row stays reachable however many newer rows name
 * the cell. A walk is not a snapshot: a row whose transaction commits after a
 * page covering its `seq` was read is missed by that walk and appears on the
 * next walk from the top. Rate-classed `'account'`, since a caller can page
 * the whole history.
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
 * Wire shape for a single cell-audit row. Narrower than
 * `AuditLogEventJson` — `account_id` and `target_account_id` are
 * deliberately omitted so this verb does NOT surface the actor↔account
 * join. `target_actor_id` and `metadata` are dropped too: `target_actor_id`
 * is NULL for every cell-domain event (the grant recipient lives inside
 * `metadata.principal` on grant rows, not on the audit-log top-level
 * field); `metadata` is unread by the timeline UI.
 *
 * `ip` is also omitted: it is PII about the actors who touched the cell,
 * and this per-cell timeline has no need for it (admins reach the full
 * `audit_log` surface, which carries `ip`, through the admin audit verbs).
 *
 * All omitted fields can be re-added under a richer event-detail view later —
 * keep the wire surface honest about what consumers use.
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

/** The page size `cell_audit_list` returns when the input gives no `limit`. */
export const CELL_AUDIT_LIST_LIMIT_DEFAULT = 50;

/** The largest `limit` `cell_audit_list` accepts. */
export const CELL_AUDIT_LIST_LIMIT_MAX = 200;

/**
 * Input for `cell_audit_list`. `limit` and `seq_before` are optional, not
 * nullable: an explicit `null` is refused. Like the other cell list bounds,
 * a refusal is the plain `invalid_params` with no declared reason, and the
 * schema step runs before the admin gate, so a non-admin sees the same 400 an
 * admin does.
 */
export const CellAuditListInput = object({
	cell_id: meta(Uuid, {
		id_access: { kind: 'admin', gate: 'field' },
		description: 'Cell whose audit trail to fetch.'
	}),
	seq_before: meta(optional(pipe(number, safe_integer, min_value(1))), {
		description:
			'Exclusive cursor: return only events with `seq` below this. Page on with the last event of the previous page.'
	}),
	limit: meta(optional(pipe(number, integer, min_value(1), max_value(CELL_AUDIT_LIST_LIMIT_MAX))), {
		description: `Max events to return (default ${CELL_AUDIT_LIST_LIMIT_DEFAULT}, max ${CELL_AUDIT_LIST_LIMIT_MAX}).`
	}),
	acting: ActingActor
});
export type CellAuditListInput = Infer<typeof CellAuditListInput>;

export const CellAuditListOutput = object({
	events: array(CellAuditEventJson)
});
export type CellAuditListOutput = Infer<typeof CellAuditListOutput>;

export const cell_audit_list_action_spec = {
	method: 'cell_audit_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CellAuditListInput,
	output: CellAuditListOutput,
	async: true,
	rate_limit: 'account',
	description:
		'List a page of the audit events referencing the cell on any of `cell_id`, `source_id`, `parent_id`, `child_id`, `target_id`, or `new_id` metadata keys, newest first; `seq_before` pages back. Global admin only — the timeline reveals who touched the cell, so everyone else, the owner of the cell included, gets the 404 a missing id gets. An admin gets that 404 for a missing or deleted cell.'
} satisfies RequestResponseActionSpec;

/** Registry export to compose into `all_cell_action_specs`. */
export const all_cell_audit_action_specs = [cell_audit_list_action_spec] as const;
