/**
 * Handlers for the cell-item RPC actions of `auth/cell_item_action_specs.ts`.
 *
 * Insert, move and remove each need edit on the list. Each is a content write to the
 * list, but for a remove that finds no item: it moves the list's `revision`,
 * `updated_at` and `updated_by`, under the list's row lock (`lock_editable_cell`), and
 * writes an audit row (`auth/cell_item_audit_metadata.ts`). Each answers the list's
 * `revision` as it leaves it, the next `expected_revision` of a client that sent one.
 *
 * To those three, a list the caller can't edit answers as a missing one, and so does an
 * item cell they can't view, with two exceptions that tell an editor a slot is
 * occupied:
 *
 * - `cell_item_remove` removes a slot whose item cell is deleted or hidden from
 *   the caller, and answers `removed: true`, so an editor can clear it.
 * - Inserting at such a slot, or moving onto it, is refused
 *   `cell_item_position_taken`.
 *
 * Moving an item out of such a slot is refused as moving from an empty one is.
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
	cell_item_insert_action_spec,
	cell_item_move_action_spec,
	cell_item_remove_action_spec,
	cell_item_find_action_spec,
	ERROR_CELL_ITEM_POSITION_TAKEN,
	ERROR_CELL_ITEM_FIND_REQUIRES_LIST_OR_ITEM,
	CELL_ITEM_FIND_REVERSE_CURSOR_GRAMMAR,
	CELL_ITEM_FIND_FORWARD_CURSOR_GRAMMAR,
	type CellItemInsertInput,
	type CellItemInsertOutput,
	type CellItemMoveInput,
	type CellItemMoveOutput,
	type CellItemRemoveInput,
	type CellItemRemoveOutput,
	type CellItemFindInput,
	type CellItemFindOutput,
	type CellItemPosition,
	type CellItemJson
} from './cell_item_action_specs.ts';
import { ERROR_CELL_NOT_FOUND, CELL_FIND_LIMIT_MAX } from './cell_action_specs.ts';
import { cell_caller_from_auth } from '../db/cell_access_sql.ts';
import {
	bump_cell_revision,
	emit_cell_audit,
	lock_editable_cell,
	require_link_end_viewable,
	require_viewable_cell
} from './cell_action_helpers.ts';
import {
	CELL_RELATION_FIND_LIMIT_DEFAULT,
	ERROR_CELL_RELATION_FIND_WITH_CELLS_LIMIT
} from './cell_relation_find_limit.ts';
import {
	parse_find_page_natural_cursor,
	to_find_page_natural,
	type FindPage
} from '../db/find_page.ts';
import { ERROR_CURSOR_INVALID } from '../http/error_schemas.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { CellJson } from './cell_json_schema.ts';
import { query_far_end_cells_json } from './cell_actions.ts';
import {
	query_cell_item_insert,
	query_cell_item_move,
	query_cell_item_remove,
	query_cell_item_find_for_list,
	query_cell_item_find_for_item,
	type CellItemRow
} from '../db/cell_item_queries.ts';
import type {
	CellItemInsertAuditMetadata,
	CellItemMoveAuditMetadata,
	CellItemRemoveAuditMetadata
} from './cell_item_audit_metadata.ts';

export const to_cell_item_json = (row: CellItemRow): CellItemJson => ({
	list_id: row.list_id,
	// unchecked: the column has no CHECK, so this trusts that every writer took
	// a validated `CellItemPosition`
	position: row.position as CellItemPosition,
	item_id: row.item_id,
	created_at: row.created_at
});

const position_taken_error = (): ReturnType<typeof jsonrpc_errors.invalid_params> =>
	jsonrpc_errors.invalid_params('cell_item position taken', {
		reason: ERROR_CELL_ITEM_POSITION_TAKEN
	});

/** Create the four `cell_item_*` RPC actions. */
export const create_cell_item_actions = (deps: ActionFactoryDeps): Array<RpcAction> => {
	const insert_handler = async (
		input: CellItemInsertInput,
		ctx: ActionActorContext
	): Promise<CellItemInsertOutput> => {
		const auth = ctx.auth;
		await lock_editable_cell(ctx, auth, input.list_id, input.expected_revision);
		// Item cell must be view-admitted, read under the list's lock — otherwise
		// insert leaks existence.
		await require_link_end_viewable(ctx, auth, input.item_id);
		let row: CellItemRow;
		try {
			row = await query_cell_item_insert(ctx, {
				list_id: input.list_id,
				position: input.position,
				item_id: input.item_id
			});
		} catch (err) {
			if (is_pg_unique_violation(err)) throw position_taken_error();
			throw err;
		}
		const revision = await bump_cell_revision(ctx, auth, input.list_id);
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_item_insert', {
			list_id: row.list_id,
			position: row.position,
			item_id: row.item_id
		} satisfies CellItemInsertAuditMetadata);
		return { item: to_cell_item_json(row), revision };
	};

	const move_handler = async (
		input: CellItemMoveInput,
		ctx: ActionActorContext
	): Promise<CellItemMoveOutput> => {
		const auth = ctx.auth;
		await lock_editable_cell(ctx, auth, input.list_id, input.expected_revision);
		let row: CellItemRow | null;
		try {
			row = await query_cell_item_move(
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
			// No slot the caller's forward find shows: empty, raced with a deleter,
			// or holding an item cell hidden from the caller or tombstoned — one answer.
			throw jsonrpc_errors.not_found('cell_item', { reason: ERROR_CELL_NOT_FOUND });
		}
		const revision = await bump_cell_revision(ctx, auth, input.list_id);
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_item_move', {
			list_id: row.list_id,
			position_old: input.position,
			position_new: row.position
		} satisfies CellItemMoveAuditMetadata);
		return { item: to_cell_item_json(row), revision };
	};

	const remove_handler = async (
		input: CellItemRemoveInput,
		ctx: ActionActorContext
	): Promise<CellItemRemoveOutput> => {
		const auth = ctx.auth;
		const { cell: list } = await lock_editable_cell(
			ctx,
			auth,
			input.list_id,
			input.expected_revision
		);
		const removed = await query_cell_item_remove(ctx, input.list_id, input.position);
		// a removal of nothing leaves the revision the lock read
		let { revision } = list;
		if (removed) {
			revision = await bump_cell_revision(ctx, auth, input.list_id);
			await emit_cell_audit(ctx, deps.audit, auth, 'cell_item_remove', {
				list_id: removed.list_id,
				position: removed.position,
				item_id: removed.item_id
			} satisfies CellItemRemoveAuditMetadata);
		}
		return { ok: true, removed: removed !== null, revision };
	};

	const find_handler = async (
		input: CellItemFindInput,
		ctx: ActionContext
	): Promise<CellItemFindOutput> => {
		const auth = ctx.auth;
		// exactly one endpoint — both optional on the wire, so the handler
		// holds the rule and names it in the reason
		if ((input.list_id === undefined) === (input.item_id === undefined)) {
			throw jsonrpc_errors.invalid_params('invalid params', {
				reason: ERROR_CELL_ITEM_FIND_REQUIRES_LIST_OR_ITEM
			});
		}
		// no more cells than one `cell_find` answers
		if (
			input.with_cells === true &&
			input.limit !== undefined &&
			input.limit > CELL_FIND_LIMIT_MAX
		) {
			throw jsonrpc_errors.invalid_params(
				"cell_item_find with_cells pages at most cell_find's cap",
				{
					reason: ERROR_CELL_RELATION_FIND_WITH_CELLS_LIMIT
				}
			);
		}
		const forward = input.list_id !== undefined;
		// A cursor is a position in the direction that minted it, named by its
		// tag: in the other it is no position, and refused. A `null` cursor is
		// the first page.
		const grammar = forward
			? CELL_ITEM_FIND_FORWARD_CURSOR_GRAMMAR
			: CELL_ITEM_FIND_REVERSE_CURSOR_GRAMMAR;
		const after =
			input.cursor != null ? parse_find_page_natural_cursor(input.cursor, grammar) : null;
		if (input.cursor != null && after === null) {
			throw jsonrpc_errors.invalid_params('cell_item_find cursor names another direction', {
				reason: ERROR_CURSOR_INVALID
			});
		}
		const limit = input.limit ?? CELL_RELATION_FIND_LIMIT_DEFAULT;
		const caller = cell_caller_from_auth(auth);
		// the far ends' cells when asked for, and how many edges the page keeps
		const read_far_ends = async <R>(
			rows: ReadonlyArray<R>,
			to_far_end: (row: R) => Uuid
		): Promise<{ cells?: Array<CellJson>; limit: number }> =>
			input.with_cells ? query_far_end_cells_json(ctx, caller, rows, limit, to_far_end) : { limit };
		let page: FindPage<CellItemJson>;
		let far_ends: Awaited<ReturnType<typeof read_far_ends>>;
		if (forward) {
			// Forward listing: gate on view of the list, then page the items
			// whose item cell the caller may view (strict target-visibility, in SQL
			// before the limit).
			const { cell: list } = await require_viewable_cell(ctx, auth, input.list_id!);
			const rows = await query_cell_item_find_for_list(ctx, caller, list.id, {
				// one past the page, to learn whether a next one exists
				limit: limit + 1,
				position_after: after?.position.key
			});
			far_ends = await read_far_ends(rows, (row) => row.item_id);
			page = to_find_page_natural(
				rows,
				far_ends.limit,
				to_cell_item_json,
				(row) => ({ edge: null, key: row.position }),
				CELL_ITEM_FIND_FORWARD_CURSOR_GRAMMAR.tags[0]!,
				'position'
			);
		} else {
			// Reverse listing: 2-layer authz. First, view of the item cell.
			const { cell: item } = await require_viewable_cell(ctx, auth, input.item_id!);
			// Then page the items whose list the caller may view — filtered in
			// SQL before the limit, so hidden lists never crowd out visible ones.
			const edge = after?.position.edge;
			const rows = await query_cell_item_find_for_item(ctx, caller, item.id, {
				limit: limit + 1,
				after: edge ? { edge, position: after.position.key } : undefined
			});
			far_ends = await read_far_ends(rows, (row) => row.list_id);
			page = to_find_page_natural(
				rows,
				far_ends.limit,
				to_cell_item_json,
				(row) => ({ edge: { micros: row.page_micros, id: row.list_id }, key: row.position }),
				CELL_ITEM_FIND_REVERSE_CURSOR_GRAMMAR.tags[0]!,
				'position'
			);
		}
		return {
			rows: page.rows,
			next_cursor: page.next_cursor,
			...(far_ends.cells ? { cells: far_ends.cells } : {})
		};
	};

	return [
		rpc_action(cell_item_insert_action_spec, insert_handler),
		rpc_action(cell_item_move_action_spec, move_handler),
		rpc_action(cell_item_remove_action_spec, remove_handler),
		rpc_action(cell_item_find_action_spec, find_handler)
	];
};
