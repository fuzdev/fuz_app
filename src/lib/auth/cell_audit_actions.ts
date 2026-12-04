/**
 * `cell_audit_list` handler — per-cell audit timeline read.
 *
 * Authz is **manage-tier** (`can_manage_cell` = admin / owner), NOT
 * `can_view_cell`. The timeline surfaces the `actor_id` of every account
 * that touched the cell (including via `cell_field` / `cell_item` / clone
 * edges where the cell is the target / child / source); exposing that to
 * mere viewers — or, for a public cell, to any authenticated caller —
 * leaks who-touched-what. Gating to admin / owner mirrors
 * `cell_grant_list` ("the audit trail is the manager's to read"). Misses +
 * unauthorized reads both 404 with `cell_not_found` — private-cell
 * existence stays masked. No audit side effect (read-only). One page per
 * call, newest first; the caller pages on with `seq_before`.
 *
 * Reviewers stay pseudonymous here as in `cell_review_list`: a
 * `cell_review` or `cell_proposal_review` row answers `actor_id: null`
 * unless the caller has review authority over the cell's governing root
 * (`cell_review_authority`: a global admin, the root's owner, or a moderator
 * of the root) — the contribution's owner reads the timeline, not who
 * reviewed it. A moderator's review authority unmasks reviewers but grants no
 * access: the gate stays manage-tier.
 *
 * @module
 */

import { rpc_action, type ActionActorContext, type RpcAction } from '../actions/action_types.ts';
import type { AuditLogEvent } from './audit_log_schema.ts';

import {
	cell_audit_list_action_spec,
	CELL_AUDIT_LIST_LIMIT_DEFAULT,
	type CellAuditEventJson,
	type CellAuditListInput,
	type CellAuditListOutput
} from './cell_audit_action_specs.ts';
import { query_audit_log_list_by_cell } from '../db/cell_audit_queries.ts';
import { require_manageable_cell } from './cell_action_helpers.ts';
import { cell_review_authority } from './cell_steward.ts';
import { has_scoped_role } from './request_context.ts';
import { ROLE_ADMIN } from './role_schema.ts';
import type { CellActionsOptions } from './cell_actions.ts';

/**
 * Project a DB row onto the narrowed wire shape. `account_id` /
 * `target_account_id` / `target_actor_id` / `metadata` / `ip` are
 * deliberately omitted — see `CellAuditEventJson` docstring for the
 * rationale.
 */
const to_cell_audit_event_json = (
	row: AuditLogEvent,
	shows_reviewer: boolean
): CellAuditEventJson => ({
	id: row.id,
	seq: row.seq,
	event_type: row.event_type,
	outcome: row.outcome,
	actor_id: shows_reviewer || !CELL_REVIEW_EVENT_TYPES.has(row.event_type) ? row.actor_id : null,
	created_at: row.created_at
});

/** The event types whose actor is a reviewer, redacted to anyone who doesn't review the cell. */
const CELL_REVIEW_EVENT_TYPES: ReadonlySet<string> = new Set([
	'cell_review',
	'cell_proposal_review'
]);

/**
 * Create the cell audit-timeline RPC action.
 *
 * @param options - the role registry the reviewer unmasking reads its moderator roles from
 * @returns `cell_audit_list`
 */
export const create_cell_audit_actions = (options: CellActionsOptions): Array<RpcAction> => {
	const { roles } = options;
	const handler = async (
		input: CellAuditListInput,
		ctx: ActionActorContext
	): Promise<CellAuditListOutput> => {
		const auth = ctx.auth;
		// Manage-tier gate (admin / owner). A populated timeline leaks both
		// the existence of the cell and the actor IDs that touched it (incl.
		// across `cell_field` / `cell_item` / clone edges), so viewers — and
		// any authed caller on a public cell — must NOT read it. Non-managers
		// get the same 404 as a non-viewer on `cell_get` (IDOR mask). Grants
		// aren't consulted (manage tier is owner/admin only).
		const cell = await require_manageable_cell(ctx, auth, input.cell_id);
		const rows = await query_audit_log_list_by_cell(ctx, cell.id, {
			limit: input.limit ?? CELL_AUDIT_LIST_LIMIT_DEFAULT,
			seq_before: input.seq_before
		});
		const shows_reviewer =
			has_scoped_role(auth, ROLE_ADMIN, null) ||
			(await cell_review_authority(ctx, auth, cell, roles)).reviewer !== null;
		return { events: rows.map((row) => to_cell_audit_event_json(row, shows_reviewer)) };
	};

	return [rpc_action(cell_audit_list_action_spec, handler)];
};
