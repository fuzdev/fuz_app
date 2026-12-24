/**
 * The `cell_audit_find` handler: a cell's audit timeline, a page to a call.
 *
 * Gated on the global `admin` role and on no cell level, the owner's included, since
 * the timeline names the actors who touched the cell.
 *
 * @module
 */

import { rpc_action, type ActionActorContext, type RpcAction } from '../actions/action_types.ts';
import type { AuditLogEvent } from './audit_log_schema.ts';
import { has_scoped_role } from './request_context.ts';
import { ROLE_ADMIN } from './role_schema.ts';

import {
	cell_audit_find_action_spec,
	CELL_AUDIT_FIND_LIMIT_DEFAULT,
	type CellAuditEventJson,
	type CellAuditFindInput,
	type CellAuditFindOutput
} from './cell_audit_action_specs.ts';
import { query_audit_log_find_by_cell } from '../db/cell_audit_queries.ts';
import { cell_not_found_error, require_viewable_cell } from './cell_action_helpers.ts';

const to_cell_audit_event_json = (row: AuditLogEvent): CellAuditEventJson => ({
	id: row.id,
	seq: row.seq,
	event_type: row.event_type,
	outcome: row.outcome,
	actor_id: row.actor_id,
	created_at: row.created_at
});

/** Create the cell audit-timeline RPC action, `cell_audit_find`. */
export const create_cell_audit_actions = (): Array<RpcAction> => {
	const handler = async (
		input: CellAuditFindInput,
		ctx: ActionActorContext
	): Promise<CellAuditFindOutput> => {
		const auth = ctx.auth;
		// A non-admin gets the 404 before any read, so the answer can't differ by
		// what they hold on the cell. An admin views every live cell, so the read
		// is the miss check.
		if (!has_scoped_role(auth, ROLE_ADMIN, null)) throw cell_not_found_error();
		const { cell } = await require_viewable_cell(ctx, auth, input.cell_id);
		const rows = await query_audit_log_find_by_cell(ctx, cell.id, {
			limit: input.limit ?? CELL_AUDIT_FIND_LIMIT_DEFAULT,
			seq_before: input.seq_before
		});
		return { events: rows.map(to_cell_audit_event_json) };
	};

	return [rpc_action(cell_audit_find_action_spec, handler)];
};
