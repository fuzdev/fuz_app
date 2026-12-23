/**
 * Handlers for the cell-member RPC actions of `auth/cell_member_action_specs.ts`.
 *
 * Insert, move and remove each need edit on the list. Each one that changes a row
 * moves the list's `revision`, under the list's row lock (`lock_editable_cell`), and
 * writes an audit row (`auth/cell_member_audit_metadata.ts`).
 *
 * To those three, a list the caller can't edit answers as a missing one, and so does a
 * member cell they can't view, with two exceptions that tell an editor a slot is
 * occupied:
 *
 * - `cell_member_remove` removes a slot whose member cell is deleted or hidden from
 *   the caller, and answers `removed: true`, so an editor can clear it.
 * - Inserting at such a slot, or moving onto it, is refused
 *   `cell_member_position_taken`.
 *
 * Moving a member out of such a slot is refused as moving from an empty one is.
 *
 * @module
 */

import {
	rpc_action,
	type ActionActorContext,
	type ActionContext,
	type RpcAction
} from '../actions/action_types.ts';
import { jsonrpc_errors } from '../http/jsonrpc_errors.ts';
import { is_pg_unique_violation } from '../db/pg_error.ts';
import type { ActionFactoryDeps } from './deps.ts';

import {
	cell_member_insert_action_spec,
	cell_member_move_action_spec,
	cell_member_remove_action_spec,
	cell_member_list_action_spec,
	ERROR_CELL_MEMBER_POSITION_TAKEN,
	ERROR_CELL_MEMBER_LIST_REQUIRES_LIST_OR_MEMBER,
	CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR,
	CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR,
	type CellMemberInsertInput,
	type CellMemberInsertOutput,
	type CellMemberMoveInput,
	type CellMemberMoveOutput,
	type CellMemberRemoveInput,
	type CellMemberRemoveOutput,
	type CellMemberListInput,
	type CellMemberListOutput,
	type CellMemberPosition,
	type CellMemberJson
} from './cell_member_action_specs.ts';
import { ERROR_CELL_NOT_FOUND, CELL_LIST_LIMIT_MAX } from './cell_action_specs.ts';
import { cell_caller_from_auth } from '../db/cell_access_sql.ts';
import {
	bump_cell_revision,
	emit_cell_audit,
	lock_editable_cell,
	require_link_end_viewable,
	require_viewable_cell
} from './cell_action_helpers.ts';
import {
	CELL_RELATION_LIST_LIMIT_DEFAULT,
	ERROR_CELL_RELATION_LIST_WITH_CELLS_LIMIT
} from './cell_relation_list_limit.ts';
import {
	parse_list_page_natural_cursor,
	to_list_page_natural,
	type ListPage
} from '../db/list_page.ts';
import { ERROR_CURSOR_INVALID } from '../http/error_schemas.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { query_far_end_cells_json } from './cell_actions.ts';
import {
	query_cell_member_insert,
	query_cell_member_move,
	query_cell_member_remove,
	query_cell_member_list_for_list,
	query_cell_member_list_for_member,
	type CellMemberRow
} from '../db/cell_member_queries.ts';
import type {
	CellMemberInsertAuditMetadata,
	CellMemberMoveAuditMetadata,
	CellMemberRemoveAuditMetadata
} from './cell_member_audit_metadata.ts';

export const to_cell_member_json = (row: CellMemberRow): CellMemberJson => ({
	list_id: row.list_id,
	// unchecked: the column has no CHECK, so this trusts that every writer took
	// a validated `CellMemberPosition`
	position: row.position as CellMemberPosition,
	member_id: row.member_id,
	created_at: row.created_at
});

const position_taken_error = (): ReturnType<typeof jsonrpc_errors.invalid_params> =>
	jsonrpc_errors.invalid_params('cell_member position taken', {
		reason: ERROR_CELL_MEMBER_POSITION_TAKEN
	});

/** Create the four `cell_member_*` RPC actions. */
export const create_cell_member_actions = (deps: ActionFactoryDeps): Array<RpcAction> => {
	const insert_handler = async (
		input: CellMemberInsertInput,
		ctx: ActionActorContext
	): Promise<CellMemberInsertOutput> => {
		const auth = ctx.auth;
		await lock_editable_cell(ctx, auth, input.list_id);
		// Member cell must be view-admitted, read under the list's lock — otherwise
		// insert leaks existence.
		await require_link_end_viewable(ctx, auth, input.member_id);
		let row: CellMemberRow;
		try {
			row = await query_cell_member_insert(ctx, {
				list_id: input.list_id,
				position: input.position,
				member_id: input.member_id
			});
		} catch (err) {
			if (is_pg_unique_violation(err)) throw position_taken_error();
			throw err;
		}
		await bump_cell_revision(ctx, input.list_id);
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_member_insert', {
			list_id: row.list_id,
			position: row.position,
			member_id: row.member_id
		} satisfies CellMemberInsertAuditMetadata);
		return { member: to_cell_member_json(row) };
	};

	const move_handler = async (
		input: CellMemberMoveInput,
		ctx: ActionActorContext
	): Promise<CellMemberMoveOutput> => {
		const auth = ctx.auth;
		await lock_editable_cell(ctx, auth, input.list_id);
		let row: CellMemberRow | null;
		try {
			row = await query_cell_member_move(
				ctx,
				cell_caller_from_auth(auth),
				input.list_id,
				input.position,
				input.new_position
			);
		} catch (err) {
			if (is_pg_unique_violation(err)) throw position_taken_error();
			throw err;
		}
		if (!row) {
			// No slot the caller's forward list shows: empty, raced with a deleter,
			// or holding a member cell hidden from the caller or tombstoned — one answer.
			throw jsonrpc_errors.not_found('cell_member', { reason: ERROR_CELL_NOT_FOUND });
		}
		await bump_cell_revision(ctx, input.list_id);
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_member_move', {
			list_id: row.list_id,
			position_old: input.position,
			position_new: row.position
		} satisfies CellMemberMoveAuditMetadata);
		return { member: to_cell_member_json(row) };
	};

	const remove_handler = async (
		input: CellMemberRemoveInput,
		ctx: ActionActorContext
	): Promise<CellMemberRemoveOutput> => {
		const auth = ctx.auth;
		await lock_editable_cell(ctx, auth, input.list_id);
		const removed = await query_cell_member_remove(ctx, input.list_id, input.position);
		if (removed) {
			await bump_cell_revision(ctx, input.list_id);
			await emit_cell_audit(ctx, deps.audit, auth, 'cell_member_remove', {
				list_id: removed.list_id,
				position: removed.position,
				member_id: removed.member_id
			} satisfies CellMemberRemoveAuditMetadata);
		}
		return { ok: true, removed: removed !== null };
	};

	const list_handler = async (
		input: CellMemberListInput,
		ctx: ActionContext
	): Promise<CellMemberListOutput> => {
		const auth = ctx.auth;
		// exactly one endpoint — both optional on the wire, so the handler
		// holds the rule and names it in the reason
		if ((input.list_id === undefined) === (input.member_id === undefined)) {
			throw jsonrpc_errors.invalid_params('invalid params', {
				reason: ERROR_CELL_MEMBER_LIST_REQUIRES_LIST_OR_MEMBER
			});
		}
		// no more cells than one `cell_list` answers
		if (
			input.with_cells === true &&
			input.limit !== undefined &&
			input.limit > CELL_LIST_LIMIT_MAX
		) {
			throw jsonrpc_errors.invalid_params(
				"cell_member_list with_cells pages at most cell_list's cap",
				{
					reason: ERROR_CELL_RELATION_LIST_WITH_CELLS_LIMIT
				}
			);
		}
		const forward = input.list_id !== undefined;
		// A cursor is a position in the direction that minted it, named by its
		// tag: in the other it is no position, and refused. A `null` cursor is
		// the first page.
		const grammar = forward
			? CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR
			: CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR;
		const after =
			input.cursor != null ? parse_list_page_natural_cursor(input.cursor, grammar) : null;
		if (input.cursor != null && after === null) {
			throw jsonrpc_errors.invalid_params('cell_member_list cursor names another direction', {
				reason: ERROR_CURSOR_INVALID
			});
		}
		const limit = input.limit ?? CELL_RELATION_LIST_LIMIT_DEFAULT;
		const caller = cell_caller_from_auth(auth);
		let page: ListPage<CellMemberJson>;
		let far_ends: Array<Uuid>;
		if (forward) {
			// Forward listing: gate on view of the list, then page the members
			// whose member cell the caller may view (strict target-visibility, in SQL
			// before the limit).
			const { cell: list } = await require_viewable_cell(ctx, auth, input.list_id!);
			const rows = await query_cell_member_list_for_list(ctx, caller, list.id, {
				// one past the page, to learn whether a next one exists
				limit: limit + 1,
				position_after: after?.position.key
			});
			page = to_list_page_natural(
				rows,
				limit,
				to_cell_member_json,
				(row) => ({ edge: null, key: row.position }),
				CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR.tags[0]!,
				'position'
			);
			far_ends = page.items.map((m) => m.member_id);
		} else {
			// Reverse listing: 2-layer authz. First, view of the member cell.
			const { cell: member } = await require_viewable_cell(ctx, auth, input.member_id!);
			// Then page the members whose list the caller may view — filtered in
			// SQL before the limit, so hidden lists never crowd out visible ones.
			const edge = after?.position.edge;
			const rows = await query_cell_member_list_for_member(ctx, caller, member.id, {
				limit: limit + 1,
				after: edge ? { edge, position: after.position.key } : undefined
			});
			page = to_list_page_natural(
				rows,
				limit,
				to_cell_member_json,
				(row) => ({ edge: { micros: row.page_micros, id: row.list_id }, key: row.position }),
				CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR.tags[0]!,
				'position'
			);
			far_ends = page.items.map((m) => m.list_id);
		}
		return {
			items: page.items,
			next_cursor: page.next_cursor,
			...(input.with_cells ? { cells: await query_far_end_cells_json(ctx, caller, far_ends) } : {})
		};
	};

	return [
		rpc_action(cell_member_insert_action_spec, insert_handler),
		rpc_action(cell_member_move_action_spec, move_handler),
		rpc_action(cell_member_remove_action_spec, remove_handler),
		rpc_action(cell_member_list_action_spec, list_handler)
	];
};
