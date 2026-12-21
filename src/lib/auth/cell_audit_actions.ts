/**
 * `cell_audit_list` handler — per-cell audit timeline read.
 *
 * Authz is the **global `admin`** role, NOT a cell level: the cell's owner
 * doesn't read it either. The timeline surfaces the `actor_id` of every
 * account that touched the cell (including via `cell_field` / `cell_member` /
 * clone edges where the cell is the target / child / source), so exposing it
 * to viewers, editors, or a public cell's every caller would leak
 * who-touched-what. Everyone but an admin gets the `cell_not_found` 404 a
 * missing id gets, and so does an admin naming a missing or deleted cell, so
 * private-cell existence stays masked. No audit side effect (read-only). One
 * page per call, newest first; the caller pages on with `seq_before`.
 *
 * @module
 */

import { rpc_action, type ActionActorContext, type RpcAction } from '../actions/action_types.ts';
import type { AuditLogEvent } from './audit_log_schema.ts';
import { has_scoped_role } from './request_context.ts';
import { ROLE_ADMIN } from './role_schema.ts';

import {
	cell_audit_list_action_spec,
	CELL_AUDIT_LIST_LIMIT_DEFAULT,
	type CellAuditEventJson,
	type CellAuditListInput,
	type CellAuditListOutput
} from './cell_audit_action_specs.ts';
import { query_audit_log_list_by_cell } from '../db/cell_audit_queries.ts';
import { cell_not_found_error, require_viewable_cell } from './cell_action_helpers.ts';

/**
 * Project a DB row onto the narrowed wire shape. `account_id` /
 * `target_account_id` / `target_actor_id` / `metadata` / `ip` are
 * deliberately omitted — see `CellAuditEventJson` docstring for the
 * rationale.
 */
const to_cell_audit_event_json = (row: AuditLogEvent): CellAuditEventJson => ({
	id: row.id,
	seq: row.seq,
	event_type: row.event_type,
	outcome: row.outcome,
	actor_id: row.actor_id,
	created_at: row.created_at
});

/**
 * Create the cell audit-timeline RPC action.
 *
 * @returns `cell_audit_list`
 */
export const create_cell_audit_actions = (): Array<RpcAction> => {
	const handler = async (
		input: CellAuditListInput,
		ctx: ActionActorContext
	): Promise<CellAuditListOutput> => {
		const auth = ctx.auth;
		// Global admin only: a populated timeline leaks both the existence of
		// the cell and the actor ids that touched it. A non-admin gets the
		// 404 a missing id gets, before any read, so the answer can't differ
		// by what the caller holds on the cell. An admin views every live
		// cell, so the read is the miss check: a missing or deleted id is
		// that same 404.
		if (!has_scoped_role(auth, ROLE_ADMIN, null)) throw cell_not_found_error();
		const { cell } = await require_viewable_cell(ctx, auth, input.cell_id);
		const rows = await query_audit_log_list_by_cell(ctx, cell.id, {
			limit: input.limit ?? CELL_AUDIT_LIST_LIMIT_DEFAULT,
			seq_before: input.seq_before
		});
		return { events: rows.map(to_cell_audit_event_json) };
	};

	return [rpc_action(cell_audit_list_action_spec, handler)];
};
