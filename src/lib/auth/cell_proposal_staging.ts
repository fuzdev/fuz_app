/**
 * Content writes and review: whether a content verb writes the cell or stages
 * a proposal, the staging itself, and the replay of a proposal's ops when a
 * reviewer admits it.
 *
 * A content write — `cell_update` with `data` or `path`, `cell_field_set` /
 * `_delete` on the source, `cell_item_insert` / `_delete` / `_move` on the
 * parent — first locks the cell row and reads it under the lock
 * (`prepare_cell_content_write`). On an `'admitted'` contribution whose
 * write needs review (`cell_edit_needs_review`) the verb does not touch the
 * cell: it appends `{op, input}` to the caller's open proposal for the cell
 * (`stage_cell_proposal_op`) and answers with it. Every other write is
 * direct and moves `revision` by one. A proposal's apply
 * (`apply_cell_proposal_ops`) replays its ops through the query functions and
 * the validation the direct verbs use, under the cell row lock, and moves
 * `revision` once.
 *
 * Lock order, in every writer: the cell row (`query_cell_lock_for_write`,
 * `FOR NO KEY UPDATE`), then the proposal row, then relation rows. Twin of the
 * Rust `fuz_cell_actions` proposal staging.
 *
 * @module
 */

import type { Json } from '@fuzdev/fuz_util/json.ts';

import type { ActionContext } from '../actions/action_types.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { jsonrpc_errors, to_thrown_jsonrpc_error } from '../http/jsonrpc_errors.ts';
import { pg_error_code } from '../db/pg_error.ts';
import {
	query_cell_bump_revision,
	query_cell_lock_for_write,
	query_cell_update,
	type CellRow
} from '../db/cell_queries.ts';
import {
	query_cell_proposal_amend,
	query_cell_proposal_lock_open,
	query_cell_proposal_open,
	type CellProposalRow
} from '../db/cell_proposal_queries.ts';
import { query_cell_field_delete, query_cell_field_set } from '../db/cell_field_queries.ts';
import {
	query_cell_item_delete,
	query_cell_item_insert,
	query_cell_item_move
} from '../db/cell_item_queries.ts';
import { query_cell_grant_list_for_cell } from '../db/cell_grant_queries.ts';
import { build_request_context, type RequestActorContext } from './request_context.ts';
import { query_account_by_id, query_actor_by_id } from './account_queries.ts';
import { can_edit_cell, cell_viewer_from_auth } from './cell_authorize.ts';
import {
	cell_not_found_error,
	reject_kind_in_data,
	require_viewable_cell,
	validate_cell_data,
	type CellDataValidator
} from './cell_action_helpers.ts';
import { require_new_refs_held_by_actor } from './cell_ref_admission.ts';
import {
	cell_edit_needs_review,
	type CellContributionAuthorize
} from './cell_contribution_authorize.ts';
import {
	CELL_PROPOSAL_OPS_MAX,
	CellProposalOpJson,
	type CellProposalJson,
	type CellProposalOpName
} from './cell_proposal_schema.ts';
import {
	CellUpdateInput,
	ERROR_CELL_NOT_FOUND,
	ERROR_CELL_PROPOSAL_AUTHOR_FORBIDDEN,
	ERROR_CELL_PROPOSAL_CONFLICT,
	ERROR_CELL_PROPOSAL_OPS_LIMIT
} from './cell_action_specs.ts';
import { CellFieldDeleteInput, CellFieldSetInput } from './cell_field_action_specs.ts';
import {
	CellItemDeleteInput,
	CellItemInsertInput,
	CellItemMoveInput,
	ERROR_CELL_ITEM_POSITION_TAKEN
} from './cell_item_action_specs.ts';
import type { CellData } from './cell_data_schema.ts';
import { parse, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';

/** Where a content write goes: onto the cell, or into a proposal. */
export interface CellContentWritePlan {
	/** The target cell, read under its row lock. */
	cell: CellRow;
	/** Whether the write is staged in a proposal rather than applied. */
	staged: boolean;
}

/**
 * Lock a content write's target cell and decide where the write goes. The
 * row is read under `FOR NO KEY UPDATE` (`query_cell_lock_for_write`), so a
 * `cell_review` decision can't move the marker between this decision and
 * the write; the decision is `cell_edit_needs_review` on that row. The
 * handler's edit gate ran on an unlocked read, so it runs again here on the
 * locked row (`can_edit_cell`, the cell's grants read under the lock): a
 * review or grant change that landed between the two refuses as the gate
 * does, the 404 mask — and a delete that raced it is the same 404.
 *
 * @param ctx - the request context (`ctx.db` is the request transaction)
 * @param authorize_contribution - the mounted authorizer, if any
 * @param auth - the caller
 * @param cell_id - the target cell
 * @param data - the cell's `data` once the write lands, `null` when the write leaves it
 * @returns the locked row and whether to stage
 * @throws the `cell_not_found` 404 when the cell was deleted under the write, or the caller no longer edits it
 * @mutates `cell` - row-locks the target until the transaction ends
 */
export const prepare_cell_content_write = async (
	ctx: ActionContext,
	authorize_contribution: CellContributionAuthorize | undefined,
	auth: RequestActorContext,
	cell_id: Uuid,
	data: CellData | null
): Promise<CellContentWritePlan> => {
	const cell = await query_cell_lock_for_write(ctx, cell_id);
	if (!cell) throw cell_not_found_error();
	const grants = await query_cell_grant_list_for_cell(ctx, cell.id);
	if (!can_edit_cell(auth, cell, grants)) throw cell_not_found_error();
	const staged = await cell_edit_needs_review(
		ctx,
		authorize_contribution,
		auth,
		cell,
		data ?? cell.data
	);
	return { cell, staged };
};

/**
 * Move a cell's `revision` after a direct content write through another
 * table (a field or item write), under the row lock
 * `prepare_cell_content_write` took.
 *
 * @param ctx - the request context
 * @param cell_id - the cell written through
 * @throws the `cell_not_found` 404 when no live row matched (unreachable under the lock)
 * @mutates `cell` - moves `revision` on one row
 */
export const bump_cell_revision = async (ctx: ActionContext, cell_id: Uuid): Promise<void> => {
	const row = await query_cell_bump_revision(ctx, cell_id);
	if (!row) throw cell_not_found_error();
};

/** The refusal of a staging that would take a proposal past `CELL_PROPOSAL_OPS_MAX`. */
const cell_proposal_ops_limit_error = (): ReturnType<typeof jsonrpc_errors.conflict> =>
	jsonrpc_errors.conflict(`a proposal holds at most ${CELL_PROPOSAL_OPS_MAX} ops`, {
		reason: ERROR_CELL_PROPOSAL_OPS_LIMIT
	});

/**
 * Stage one content write in the caller's open proposal for `cell`: amend
 * it (append the op, `revision + 1`), or open one at the cell's current
 * `revision` (`base_revision`). Runs under the cell row lock
 * (`prepare_cell_content_write`), so one author's stagings on one cell take
 * turns, then locks the proposal row. A proposal already holding
 * `CELL_PROPOSAL_OPS_MAX` ops refuses 409 `cell_proposal_ops_limit`.
 *
 * @param ctx - the request context
 * @param auth - the caller, the proposal's author
 * @param cell - the target cell, as locked
 * @param op - the verb and its input, less `acting` and the target id
 * @returns the proposal as amended or opened
 * @throws the `cell_proposal_ops_limit` 409 at the cap
 * @mutates `cell_proposal` - inserts or updates one row
 */
export const stage_cell_proposal_op = async (
	ctx: ActionContext,
	auth: RequestActorContext,
	cell: CellRow,
	op: { op: CellProposalOpName; input: Record<string, unknown> }
): Promise<CellProposalRow> => {
	const op_json = op as unknown as Json;
	const open = await query_cell_proposal_lock_open(ctx, cell.id, auth.actor.id);
	if (open) {
		if (open.ops.length >= CELL_PROPOSAL_OPS_MAX) throw cell_proposal_ops_limit_error();
		const amended = await query_cell_proposal_amend(ctx, open.id, [...open.ops, op_json]);
		// the row is locked open, so the amend matches
		if (!amended) throw cell_not_found_error();
		return amended;
	}
	// an admitted cell is a contribution, so `root_id` is set; staging is reached only there
	if (cell.root_id === null) throw cell_not_found_error();
	return query_cell_proposal_open(ctx, {
		cell_id: cell.id,
		root_id: cell.root_id,
		created_by: auth.actor.id,
		base_revision: cell.revision,
		op: op_json
	});
};

/**
 * Wire form for a `cell_proposal` row.
 *
 * @param row - the row
 * @returns the wire shape
 */
export const to_cell_proposal_json = (row: CellProposalRow): CellProposalJson => ({
	id: row.id,
	cell_id: row.cell_id,
	root_id: row.root_id,
	created_by: row.created_by,
	base_revision: row.base_revision,
	revision: row.revision,
	ops: row.ops as Array<CellProposalOpJson>,
	state: row.state,
	created_at: row.created_at,
	updated_at: row.updated_at
});

/** The `cell_proposal_conflict` 409 for the op at `op_index`, with the refusal it met. */
const cell_proposal_conflict_error = (
	op_index: number,
	op_reason: string
): ReturnType<typeof jsonrpc_errors.conflict> =>
	jsonrpc_errors.conflict('a proposal op failed on replay; nothing was applied', {
		reason: ERROR_CELL_PROPOSAL_CONFLICT,
		op_index,
		op_reason
	});

/** The refusal reason a replayed op's failure carries into `cell_proposal_conflict`. */
const to_op_reason = (err: unknown): string | null => {
	const code = pg_error_code(err);
	if (code === '23505') return ERROR_CELL_ITEM_POSITION_TAKEN;
	// a foreign key to a cell that is gone (a purged target or child)
	if (code === '23503') return ERROR_CELL_NOT_FOUND;
	const thrown = to_thrown_jsonrpc_error(err);
	if (!thrown) return null;
	const data = thrown.data as { reason?: unknown } | undefined;
	return typeof data?.reason === 'string' ? data.reason : thrown.message;
};

/** Parse a staged op's input with its verb's own input schema, the target id restored. */
const parse_op_input = <T>(
	schema: AnySchema,
	input: Record<string, unknown>,
	target: Record<string, string>
): T => {
	const result = parse(schema, { ...input, ...target });
	if (!result.ok) {
		throw jsonrpc_errors.invalid_params('a staged op no longer parses', {
			reason: 'invalid_params'
		});
	}
	return result.value as T;
};

/**
 * A proposal's author as a request context — the live actor, its live
 * account and its active role grants, read now — or `null` when the actor or
 * its account is deleted. What a proposal's admit checks the author's edit
 * authority on and replays its ops as.
 *
 * @param ctx - the request context
 * @param actor_id - the proposal's `created_by`
 * @returns the author's context, or `null` when it no longer acts
 */
export const load_cell_proposal_author = async (
	ctx: ActionContext,
	actor_id: Uuid
): Promise<RequestActorContext | null> => {
	const actor = await query_actor_by_id(ctx, actor_id);
	if (!actor || actor.deleted_at !== null) return null;
	const account = await query_account_by_id(ctx, actor.account_id);
	if (!account) return null;
	return build_request_context(ctx, account, actor);
};

/**
 * Require that a proposal's author can still write the cell it proposes to:
 * a live author (`load_cell_proposal_author`) whom `can_edit_cell` admits on
 * the locked row with the cell's current grants. Else 409
 * `cell_proposal_author_forbidden` — the edit authority the author staged
 * under is gone (a revoked editor grant, a deleted account), so its writes
 * don't land; the proposal stays open, and a reject still decides it.
 *
 * @param ctx - the request context (under the cell row lock)
 * @param proposal - the proposal
 * @param cell - its cell, as locked
 * @returns the author's context, for the replay
 * @throws the `cell_proposal_author_forbidden` 409
 */
export const require_cell_proposal_author_edits = async (
	ctx: ActionContext,
	proposal: CellProposalRow,
	cell: CellRow
): Promise<RequestActorContext> => {
	const author = await load_cell_proposal_author(ctx, proposal.created_by);
	const grants = author ? await query_cell_grant_list_for_cell(ctx, cell.id) : null;
	if (!author || !can_edit_cell(author, cell, grants)) {
		throw jsonrpc_errors.conflict("the proposal's author can no longer edit the cell", {
			reason: ERROR_CELL_PROPOSAL_AUTHOR_FORBIDDEN
		});
	}
	return author;
};

/** Options for `apply_cell_proposal_ops`. */
export interface ApplyCellProposalOpsOptions {
	/** The proposal's author, as `require_cell_proposal_author_edits` loaded it. */
	author: RequestActorContext;
	/** The consumer's per-kind `data` validator, as the direct `cell_update` runs it. */
	validate_data?: CellDataValidator;
}

/**
 * Replay an admitted proposal's ops on its cell, in order, in the request
 * transaction and under the cell row lock the reviewer took — each through
 * the query function and the validation its direct verb uses: a staged
 * `cell_update`'s `data` through the kind check, the per-kind validator and
 * ref possession against the author's holdings; a field target, an item
 * child and a moved slot through the author's view, as the direct verb
 * checked the author when it staged; an item slot through its uniqueness.
 * The caller has checked the author still edits the cell
 * (`require_cell_proposal_author_edits`). Deletes of an empty slot or a missing field are
 * no-ops, as on the direct verbs. Then `revision` moves once for the whole
 * apply, stamping `updated_by` (the author) and `updated_at`, whatever the
 * ops touched.
 *
 * Any op failing throws 409 `cell_proposal_conflict` (its `op_index` and
 * `op_reason`), which rolls the transaction back: nothing applies and the
 * proposal stays open.
 *
 * @param ctx - the request context (in the reviewing transaction)
 * @param proposal - the proposal, locked open
 * @param cell - its cell, as locked
 * @param options - the author and the data validator
 * @returns the cell after the apply
 * @throws the `cell_proposal_conflict` 409 when an op fails
 * @mutates `cell`, `cell_field`, `cell_item` - writes each op, then moves `revision`
 */
export const apply_cell_proposal_ops = async (
	ctx: ActionContext,
	proposal: CellProposalRow,
	cell: CellRow,
	options: ApplyCellProposalOpsOptions
): Promise<CellRow> => {
	const { validate_data } = options;
	const author = options.author.actor.id;
	let current = cell;
	for (const [op_index, raw] of proposal.ops.entries()) {
		try {
			const op = parse(CellProposalOpJson, raw);
			if (!op.ok) {
				throw jsonrpc_errors.invalid_params('a staged op is malformed', {
					reason: 'invalid_params'
				});
			}
			const { input } = op.value;
			switch (op.value.op) {
				case 'cell_update': {
					const parsed = parse_op_input<CellUpdateInput>(CellUpdateInput, input, {
						cell_id: cell.id
					});
					if (parsed.data === undefined) break;
					reject_kind_in_data(parsed.data);
					validate_cell_data(validate_data, current.kind, parsed.data);
					await require_new_refs_held_by_actor(
						ctx,
						author,
						current.refs,
						parsed.data as unknown as Json
					);
					const updated = await query_cell_update(
						ctx,
						cell.id,
						{ data: parsed.data as unknown as Json, updated_by: author },
						{ bump_revision: false }
					);
					if (!updated) throw cell_not_found_error();
					current = updated;
					break;
				}
				case 'cell_field_set': {
					const parsed = parse_op_input<CellFieldSetInput>(CellFieldSetInput, input, {
						source_id: cell.id
					});
					await require_viewable_cell(ctx, options.author, parsed.target_id);
					await query_cell_field_set(ctx, {
						source_id: cell.id,
						name: parsed.name,
						target_id: parsed.target_id
					});
					break;
				}
				case 'cell_field_delete': {
					const parsed = parse_op_input<CellFieldDeleteInput>(CellFieldDeleteInput, input, {
						source_id: cell.id
					});
					await query_cell_field_delete(ctx, cell.id, parsed.name);
					break;
				}
				case 'cell_item_insert': {
					const parsed = parse_op_input<CellItemInsertInput>(CellItemInsertInput, input, {
						parent_id: cell.id
					});
					await require_viewable_cell(ctx, options.author, parsed.child_id);
					await query_cell_item_insert(ctx, {
						parent_id: cell.id,
						position: parsed.position,
						child_id: parsed.child_id
					});
					break;
				}
				case 'cell_item_move': {
					const parsed = parse_op_input<CellItemMoveInput>(CellItemMoveInput, input, {
						parent_id: cell.id
					});
					const moved = await query_cell_item_move(
						ctx,
						cell_viewer_from_auth(options.author),
						cell.id,
						parsed.position,
						parsed.new_position
					);
					if (!moved) {
						throw jsonrpc_errors.not_found('cell_item', { reason: ERROR_CELL_NOT_FOUND });
					}
					break;
				}
				case 'cell_item_delete': {
					const parsed = parse_op_input<CellItemDeleteInput>(CellItemDeleteInput, input, {
						parent_id: cell.id
					});
					await query_cell_item_delete(ctx, cell.id, parsed.position);
					break;
				}
			}
		} catch (err) {
			const op_reason = to_op_reason(err);
			if (op_reason === null) throw err;
			throw cell_proposal_conflict_error(op_index, op_reason);
		}
	}
	// one revision and one stamp for the whole apply, a field- or item-only one too
	const bumped = await query_cell_bump_revision(ctx, cell.id, { updated_by: author });
	if (!bumped) throw cell_not_found_error();
	return bumped;
};
