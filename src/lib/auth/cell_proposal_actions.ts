/**
 * Cell proposal and review-record RPC handlers: `cell_proposal_list`,
 * `cell_proposal_withdraw`, `cell_proposal_review`, `cell_review_list`.
 * Their specs sit with the generic verbs in `auth/cell_action_specs.ts`
 * (their outputs carry `CellJson`); staging and the apply are
 * `auth/cell_proposal_staging.ts`.
 *
 * Who sees a proposal: its author (the acting actor that staged it), and a
 * reviewer of its governing root (`root_reviewer` — a global admin, the
 * root's owner, or a moderator of the root), the same authority `cell_review`
 * asks. Anyone else, and everyone once the cell is deleted, gets the 404 mask
 * (`cell_proposal_not_found`). Reviewing is the reviewers' alone (403
 * `cell_review_forbidden` to an author who can see it), and a moderator
 * decides no proposal its account authored nor one on a contribution its
 * account authored (403 `cell_review_own_contribution`); withdrawing is the
 * author's alone (the 404 mask to anyone else). A review's authority is judged
 * again under the root's scope lock and the caller's account row before it
 * takes any row (`reconfirm_review_authority`): a teardown of the root or a
 * removal of the caller in flight refuses it 403 `role_revoked`.
 *
 * A review records a `cell_review_decision` row and computes the proposal's
 * outcome from its decisions at its current revision
 * (`resolve_cell_review_outcome`): admitted replays its ops on the cell
 * (`apply_cell_proposal_ops`) as its author — who must still edit the cell
 * (409 `cell_proposal_author_forbidden`) — and ends it `applied`, rejected
 * ends it `rejected`, pending leaves it open for the next reviewer. The
 * output carries the cell only when the caller can view it or the steward
 * rule admits it (`can_view_cell`, `cell_steward_admits`): a verdict that
 * leaves a narrowed-private contribution admitted returns no cell. Twin of
 * the Rust `fuz_cell_actions` proposal handlers.
 *
 * @module
 */

import { rpc_action, type ActionActorContext, type RpcAction } from '../actions/action_types.ts';
import { jsonrpc_errors } from '../http/jsonrpc_errors.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { query_cell_get, query_cell_lock_for_write, type CellRow } from '../db/cell_queries.ts';
import {
	CELL_PROPOSAL_OPEN,
	query_cell_proposal_end,
	query_cell_proposal_get,
	query_cell_proposal_list,
	query_cell_proposal_lock,
	type CellProposalRow
} from '../db/cell_proposal_queries.ts';
import {
	query_cell_review_decision_create,
	query_cell_review_decision_list,
	query_cell_review_decisions_ending_with,
	type CellReviewDecisionRow
} from '../db/cell_review_decision_queries.ts';
import { CELL_REVIEW_ADMITTED, CELL_REVIEW_REJECTED } from '../db/cell_review.ts';
import { query_cell_grant_list_for_cell } from '../db/cell_grant_queries.ts';
import type { ActionFactoryDeps } from './deps.ts';
import { has_scoped_role, type RequestActorContext } from './request_context.ts';
import { ROLE_ADMIN, type RoleRegistry } from './role_schema.ts';
import {
	can_manage_cell,
	can_view_cell,
	cell_viewer_from_auth,
	type RootReviewer
} from './cell_authorize.ts';
import {
	cell_review_authority,
	cell_steward_admits,
	reconfirm_review_authority
} from './cell_steward.ts';
import { query_actor_on_account } from './account_queries.ts';
import {
	cell_not_found_error,
	emit_cell_audit,
	type CellDataValidator
} from './cell_action_helpers.ts';
import {
	resolve_cell_review_outcome,
	type CellContributionAuthorize
} from './cell_contribution_authorize.ts';
import {
	apply_cell_proposal_ops,
	require_cell_proposal_author_edits,
	to_cell_proposal_json
} from './cell_proposal_staging.ts';
import { to_cell_json, type CellActionsOptions } from './cell_actions.ts';
import type { CellReviewDecisionJson } from './cell_proposal_schema.ts';
import {
	cell_proposal_list_action_spec,
	cell_proposal_review_action_spec,
	cell_proposal_withdraw_action_spec,
	cell_review_list_action_spec,
	CELL_REVIEW_LIST_LIMIT_DEFAULT,
	ERROR_CELL_PROPOSAL_BASE_STALE,
	ERROR_CELL_PROPOSAL_NOT_FOUND,
	ERROR_CELL_PROPOSAL_NOT_OPEN,
	ERROR_CELL_PROPOSAL_STALE,
	ERROR_CELL_REVIEW_FORBIDDEN,
	ERROR_CELL_REVIEW_OWN_CONTRIBUTION,
	type CellProposalListInput,
	type CellProposalListOutput,
	type CellProposalReviewInput,
	type CellProposalReviewOutput,
	type CellProposalWithdrawInput,
	type CellProposalWithdrawOutput,
	type CellReviewListInput,
	type CellReviewListOutput
} from './cell_action_specs.ts';
import type {
	CellProposalReviewAuditMetadata,
	CellProposalWithdrawAuditMetadata
} from './cell_audit_metadata.ts';

/**
 * Dependencies for `create_cell_proposal_actions` — the replay's per-kind
 * `validate_data` and the authorizer whose `review_outcome` decides, both as
 * `CellActionDeps` carries them — `authorize_contribution` required,
 * `undefined` when none is mounted (the default outcome rule then decides).
 */
export type CellProposalActionDeps = ActionFactoryDeps & {
	validate_data?: CellDataValidator;
	authorize_contribution: CellContributionAuthorize | undefined;
};

/**
 * Wire form for a `cell_review_decision` row. `decided_by` is shown only to
 * a reviewer of the cell's root (a global admin and its moderators among
 * them); a cell owner or
 * a proposal author reads the verdict, reason and time with `decided_by:
 * null` — reviewers stay pseudonymous to whom they review.
 *
 * @param row - the row
 * @param show_decided_by - whether the caller reviews under the cell's root
 * @returns the wire shape
 */
export const to_cell_review_decision_json = (
	row: CellReviewDecisionRow,
	show_decided_by: boolean
): CellReviewDecisionJson => ({
	id: row.id,
	cell_id: row.cell_id,
	proposal_id: row.proposal_id,
	decided_by: show_decided_by ? row.decided_by : null,
	verdict: row.verdict,
	reason: row.reason,
	decided_revision: row.decided_revision,
	created_at: row.created_at
});

/** The proposal's IDOR mask — a miss and a proposal the caller may not see answer alike. */
const cell_proposal_not_found_error = (): ReturnType<typeof jsonrpc_errors.not_found> =>
	jsonrpc_errors.not_found('cell_proposal', { reason: ERROR_CELL_PROPOSAL_NOT_FOUND });

const cell_proposal_not_open_error = (): ReturnType<typeof jsonrpc_errors.conflict> =>
	jsonrpc_errors.conflict('proposal is not open', { reason: ERROR_CELL_PROPOSAL_NOT_OPEN });

/** A proposal, its live cell, its root (when live), and how the caller reviews it. */
interface SeenProposal {
	proposal: CellProposalRow;
	cell: CellRow;
	root: CellRow | null;
	reviewer: RootReviewer | null;
}

/**
 * Load a proposal and gate the caller on seeing it — its author, or a reviewer
 * of its live governing root — on a live cell; anything else is the 404 mask.
 */
const require_seen_proposal = async (
	deps: QueryDeps,
	auth: RequestActorContext,
	proposal_id: Uuid,
	roles: RoleRegistry
): Promise<SeenProposal> => {
	const proposal = await query_cell_proposal_get(deps, proposal_id);
	if (!proposal) throw cell_proposal_not_found_error();
	const cell = await query_cell_get(deps, proposal.cell_id);
	if (!cell) throw cell_proposal_not_found_error();
	const { root, reviewer } = await cell_review_authority(deps, auth, cell, roles);
	if (reviewer === null && proposal.created_by !== auth.actor.id) {
		throw cell_proposal_not_found_error();
	}
	return { proposal, cell, root, reviewer };
};

/**
 * Whether the caller's account authored `actor_id`'s work — the self-review
 * test a moderator's decision takes. A NULL author is no one's.
 */
const authored_by_caller = async (
	deps: QueryDeps,
	auth: RequestActorContext,
	actor_id: Uuid | null
): Promise<boolean> => actor_id !== null && query_actor_on_account(deps, actor_id, auth.account.id);

/**
 * Create the proposal and review-record RPC actions.
 *
 * @param deps - `CellProposalActionDeps`
 * @param options - the role registry the review authority reads its moderator roles from
 * @returns `cell_proposal_list`, `cell_proposal_withdraw`, `cell_proposal_review`, `cell_review_list`
 */
export const create_cell_proposal_actions = (
	deps: CellProposalActionDeps,
	options: CellActionsOptions
): Array<RpcAction> => {
	const { validate_data, authorize_contribution } = deps;
	const { roles } = options;

	const list_handler = async (
		input: CellProposalListInput,
		ctx: ActionActorContext
	): Promise<CellProposalListOutput> => {
		const auth = ctx.auth;
		const rows = await query_cell_proposal_list(ctx, {
			cell_id: input.cell_id,
			root_id: input.root_id,
			state: input.state ?? CELL_PROPOSAL_OPEN,
			viewer: cell_viewer_from_auth(auth),
			moderator_roles: roles.moderator_roles,
			limit: input.limit ?? CELL_REVIEW_LIST_LIMIT_DEFAULT,
			offset: input.offset
		});
		return { proposals: rows.map(to_cell_proposal_json) };
	};

	const withdraw_handler = async (
		input: CellProposalWithdrawInput,
		ctx: ActionActorContext
	): Promise<CellProposalWithdrawOutput> => {
		const auth = ctx.auth;
		const proposal = await query_cell_proposal_get(ctx, input.proposal_id);
		// the author's alone: anyone else, a reviewer included, gets the mask
		if (!proposal || proposal.created_by !== auth.actor.id) throw cell_proposal_not_found_error();
		if (!(await query_cell_get(ctx, proposal.cell_id))) throw cell_proposal_not_found_error();
		const ended = await query_cell_proposal_end(ctx, proposal.id, 'withdrawn', {
			created_by: auth.actor.id
		});
		if (!ended) throw cell_proposal_not_open_error();
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_proposal_withdraw', {
			proposal_id: ended.id,
			cell_id: ended.cell_id
		} satisfies CellProposalWithdrawAuditMetadata);
		return { proposal: to_cell_proposal_json(ended) };
	};

	const review_handler = async (
		input: CellProposalReviewInput,
		ctx: ActionActorContext
	): Promise<CellProposalReviewOutput> => {
		const auth = ctx.auth;
		const seen = await require_seen_proposal(ctx, auth, input.proposal_id, roles);
		if (seen.reviewer === null) {
			throw jsonrpc_errors.forbidden(
				'cell_proposal_review requires review authority over the governing root',
				{ reason: ERROR_CELL_REVIEW_FORBIDDEN }
			);
		}
		// Judged again under the root's scope lock and the caller's account row,
		// before any row of the review: a teardown of the root or a removal of
		// the caller in flight is waited for and read (`reconfirm_review_authority`)
		const { root, reviewer } = await reconfirm_review_authority(
			ctx,
			auth,
			seen.proposal.root_id,
			roles
		);
		// a moderator decides nothing changing their own post: neither a proposal
		// their account authored nor one on a contribution it authored. Before
		// the row locks, so the lock order and the revision binding are untouched
		if (
			reviewer === 'moderator' &&
			((await authored_by_caller(ctx, auth, seen.proposal.created_by)) ||
				(await authored_by_caller(ctx, auth, seen.cell.created_by)))
		) {
			throw jsonrpc_errors.forbidden('a moderator does not decide their own contribution', {
				reason: ERROR_CELL_REVIEW_OWN_CONTRIBUTION
			});
		}
		// cell row first, then the proposal row — every proposal writer's order
		const cell = await query_cell_lock_for_write(ctx, seen.proposal.cell_id);
		if (!cell) throw cell_proposal_not_found_error();
		const proposal = await query_cell_proposal_lock(ctx, seen.proposal.id);
		if (!proposal) throw cell_proposal_not_found_error();
		if (proposal.state !== CELL_PROPOSAL_OPEN) throw cell_proposal_not_open_error();
		if (proposal.revision !== input.expected_revision) {
			throw jsonrpc_errors.conflict('proposal has been amended since the revision reviewed', {
				reason: ERROR_CELL_PROPOSAL_STALE
			});
		}
		const base_stale = cell.revision !== proposal.base_revision;
		const base_stale_error = (): ReturnType<typeof jsonrpc_errors.conflict> =>
			jsonrpc_errors.conflict('cell has changed since the proposal opened', {
				reason: ERROR_CELL_PROPOSAL_BASE_STALE
			});
		if (input.verdict === 'admit' && base_stale) throw base_stale_error();
		// the author's edit authority, as the admit would write with it; a reject
		// writes nothing of the author's, so it decides whatever became of it
		let author =
			input.verdict === 'admit'
				? await require_cell_proposal_author_edits(ctx, proposal, cell)
				: null;
		const decision = await query_cell_review_decision_create(ctx, {
			cell_id: cell.id,
			proposal_id: proposal.id,
			decided_by: auth.actor.id,
			verdict: input.verdict,
			reason: input.reason ?? null,
			decided_revision: proposal.revision
		});
		const outcome = await resolve_cell_review_outcome(ctx, authorize_contribution, {
			target: 'proposal',
			root_policy: root.policy,
			decisions: await query_cell_review_decisions_ending_with(ctx, decision)
		});
		let after_cell = cell;
		let after_proposal = proposal;
		if (outcome === CELL_REVIEW_ADMITTED) {
			// an override can admit on a reject verdict; the base must hold either way
			if (base_stale) throw base_stale_error();
			author ??= await require_cell_proposal_author_edits(ctx, proposal, cell);
			after_cell = await apply_cell_proposal_ops(ctx, proposal, cell, { author, validate_data });
			const ended = await query_cell_proposal_end(ctx, proposal.id, 'applied');
			if (!ended) throw cell_proposal_not_open_error();
			after_proposal = ended;
		} else if (outcome === CELL_REVIEW_REJECTED) {
			const ended = await query_cell_proposal_end(ctx, proposal.id, 'rejected');
			if (!ended) throw cell_proposal_not_open_error();
			after_proposal = ended;
		}
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_proposal_review', {
			proposal_id: proposal.id,
			cell_id: cell.id,
			root_id: proposal.root_id,
			verdict: input.verdict,
			decision_id: decision.id,
			revision: proposal.revision,
			state: after_proposal.state
		} satisfies CellProposalReviewAuditMetadata);
		// the output shows the cell only to a caller who views or stewards it:
		// review authority reaches cells its holder can't read
		const sees_cell =
			can_view_cell(auth, after_cell, await query_cell_grant_list_for_cell(ctx, after_cell.id)) ||
			(await cell_steward_admits(ctx, auth, after_cell, roles));
		return {
			proposal: to_cell_proposal_json(after_proposal),
			...(sees_cell && { cell: to_cell_json(after_cell) })
		};
	};

	const review_list_handler = async (
		input: CellReviewListInput,
		ctx: ActionActorContext
	): Promise<CellReviewListOutput> => {
		const auth = ctx.auth;
		const cell = await query_cell_get(ctx, input.cell_id);
		if (!cell) throw cell_not_found_error();
		const { reviewer } = await cell_review_authority(ctx, auth, cell, roles);
		const is_reviewer = reviewer !== null;
		const is_admin = has_scoped_role(auth, ROLE_ADMIN, null);
		if (!is_reviewer) {
			const grants = await query_cell_grant_list_for_cell(ctx, cell.id);
			const sees =
				can_view_cell(auth, cell, grants) || (await cell_steward_admits(ctx, auth, cell, roles));
			if (!sees) throw cell_not_found_error();
		}
		// the owner and the root's reviewers (managers and moderators) read every
		// decision; anyone else the decisions on the proposals it authored
		const reads_all = is_reviewer || can_manage_cell(auth, cell);
		const rows = await query_cell_review_decision_list(ctx, cell.id, {
			proposal_author: reads_all ? null : auth.actor.id,
			limit: input.limit ?? CELL_REVIEW_LIST_LIMIT_DEFAULT,
			offset: input.offset
		});
		const show_decided_by = is_reviewer || is_admin;
		return { decisions: rows.map((r) => to_cell_review_decision_json(r, show_decided_by)) };
	};

	return [
		rpc_action(cell_proposal_list_action_spec, list_handler),
		rpc_action(cell_proposal_withdraw_action_spec, withdraw_handler),
		rpc_action(cell_proposal_review_action_spec, review_handler),
		rpc_action(cell_review_list_action_spec, review_list_handler)
	];
};
