/**
 * The handlers of the cell-field verbs, bound to the specs in
 * `auth/cell_field_action_specs.ts`. A field belongs to its source, so writing one
 * takes the caller's edit level there.
 *
 * - `cell_field_set` — edit on the source and view of the target, read under the
 *   source's row lock (`require_link_end_viewable`). A repeat of the same set is a
 *   write like any other.
 * - `cell_field_remove` — edit on the source. A field whose target the caller can't view
 *   is removed too, and answers `removed: true`, since the field list is the source
 *   editor's.
 * - `cell_field_find` — view of the cell named, the source (forward) or the target
 *   (reverse), then only the fields whose other end the caller may view, filtered in
 *   SQL before the limit.
 *
 * A miss and a level too low answer the same 404, as in `auth/cell_actions.ts`.
 *
 * A set, and a remove that removes a field, is a content write to the source: it moves
 * the source's `revision`, `updated_at` and `updated_by` under its row lock
 * (`lock_editable_cell`) and writes an audit row (`auth/cell_field_audit_metadata.ts`).
 * Both answer the source's `revision` as they leave it, the next `expected_revision` of
 * a client that sent one.
 *
 * @module
 */

import {
	rpc_action,
	type ActionActorContext,
	type ActionContext,
	type RpcAction
} from '../actions/action_types.ts';
import { CELL_FIND_LIMIT_MAX } from './cell_action_specs.ts';
import { jsonrpc_errors } from '../http/jsonrpc_errors.ts';
import type { ActionFactoryDeps } from './deps.ts';

import {
	cell_field_set_action_spec,
	cell_field_remove_action_spec,
	cell_field_find_action_spec,
	type CellFieldSetInput,
	type CellFieldSetOutput,
	type CellFieldRemoveInput,
	type CellFieldRemoveOutput,
	type CellFieldFindInput,
	type CellFieldFindOutput,
	type CellFieldName,
	type CellFieldJson,
	ERROR_CELL_FIELD_FIND_REQUIRES_SOURCE_OR_TARGET,
	CELL_FIELD_FIND_FORWARD_CURSOR_GRAMMAR,
	CELL_FIELD_FIND_REVERSE_CURSOR_GRAMMAR
} from './cell_field_action_specs.ts';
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
	query_cell_field_set,
	query_cell_field_remove,
	query_cell_field_find_for_source,
	query_cell_field_find_for_target,
	type CellFieldRow
} from '../db/cell_field_queries.ts';
import type {
	CellFieldSetAuditMetadata,
	CellFieldRemoveAuditMetadata
} from './cell_field_audit_metadata.ts';

export const to_cell_field_json = (row: CellFieldRow): CellFieldJson => ({
	source_id: row.source_id,
	// `cell_field.name` is typed `string` on the row; brand it at the wire boundary
	name: row.name as CellFieldName,
	target_id: row.target_id,
	created_at: row.created_at
});

/** Create the three `cell_field_*` RPC actions. */
export const create_cell_field_actions = (deps: ActionFactoryDeps): Array<RpcAction> => {
	const set_handler = async (
		input: CellFieldSetInput,
		ctx: ActionActorContext
	): Promise<CellFieldSetOutput> => {
		const auth = ctx.auth;
		await lock_editable_cell(ctx, auth, input.source_id, input.expected_revision);
		await require_link_end_viewable(ctx, auth, input.target_id);
		const row = await query_cell_field_set(ctx, {
			source_id: input.source_id,
			name: input.name,
			target_id: input.target_id
		});
		const revision = await bump_cell_revision(ctx, auth, input.source_id);
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_field_set', {
			source_id: row.source_id,
			name: row.name,
			target_id: row.target_id
		} satisfies CellFieldSetAuditMetadata);
		return { field: to_cell_field_json(row), revision };
	};

	const remove_handler = async (
		input: CellFieldRemoveInput,
		ctx: ActionActorContext
	): Promise<CellFieldRemoveOutput> => {
		const auth = ctx.auth;
		const { cell: source } = await lock_editable_cell(
			ctx,
			auth,
			input.source_id,
			input.expected_revision
		);
		const removed = await query_cell_field_remove(ctx, input.source_id, input.name);
		// a removal of nothing leaves the revision the lock read
		let { revision } = source;
		if (removed) {
			revision = await bump_cell_revision(ctx, auth, input.source_id);
			await emit_cell_audit(ctx, deps.audit, auth, 'cell_field_remove', {
				source_id: removed.source_id,
				name: removed.name,
				target_id: removed.target_id
			} satisfies CellFieldRemoveAuditMetadata);
		}
		return { ok: true, removed: removed !== null, revision };
	};

	const find_handler = async (
		input: CellFieldFindInput,
		ctx: ActionContext
	): Promise<CellFieldFindOutput> => {
		const auth = ctx.auth;
		// exactly one endpoint — both optional on the wire, so the handler
		// holds the rule and names it in the reason
		if ((input.source_id === undefined) === (input.target_id === undefined)) {
			throw jsonrpc_errors.invalid_params('invalid params', {
				reason: ERROR_CELL_FIELD_FIND_REQUIRES_SOURCE_OR_TARGET
			});
		}
		// a cells answer is one cell read's worth at most, as an `ids` batch is
		if (
			input.with_cells === true &&
			input.limit !== undefined &&
			input.limit > CELL_FIND_LIMIT_MAX
		) {
			throw jsonrpc_errors.invalid_params(
				"cell_field_find with_cells pages at most cell_find's cap",
				{
					reason: ERROR_CELL_RELATION_FIND_WITH_CELLS_LIMIT
				}
			);
		}
		const forward = input.source_id !== undefined;
		// A cursor is a position in the direction that minted it, named by its
		// tag: in the other it is no position, and refused. A `null` cursor is
		// the first page.
		const grammar = forward
			? CELL_FIELD_FIND_FORWARD_CURSOR_GRAMMAR
			: CELL_FIELD_FIND_REVERSE_CURSOR_GRAMMAR;
		const after =
			input.cursor != null ? parse_find_page_natural_cursor(input.cursor, grammar) : null;
		if (input.cursor != null && after === null) {
			throw jsonrpc_errors.invalid_params('cell_field_find cursor names another direction', {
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
		let page: FindPage<CellFieldJson>;
		let far_ends: Awaited<ReturnType<typeof read_far_ends>>;
		if (forward) {
			const { cell: source } = await require_viewable_cell(ctx, auth, input.source_id!);
			const rows = await query_cell_field_find_for_source(ctx, caller, source.id, {
				// one past the page, to learn whether a next one exists
				limit: limit + 1,
				name_after: after?.position.key
			});
			far_ends = await read_far_ends(rows, (row) => row.target_id);
			page = to_find_page_natural(
				rows,
				far_ends.limit,
				to_cell_field_json,
				(row) => ({ edge: null, key: row.name }),
				CELL_FIELD_FIND_FORWARD_CURSOR_GRAMMAR.tags[0]!,
				'name'
			);
		} else {
			// View of the target first. Without it, the count of returned rows leaks
			// "at least N viewable cells link to this private target."
			const { cell: target } = await require_viewable_cell(ctx, auth, input.target_id!);
			const edge = after?.position.edge;
			const rows = await query_cell_field_find_for_target(ctx, caller, target.id, {
				limit: limit + 1,
				after: edge ? { edge, name: after.position.key } : undefined
			});
			far_ends = await read_far_ends(rows, (row) => row.source_id);
			page = to_find_page_natural(
				rows,
				far_ends.limit,
				to_cell_field_json,
				(row) => ({ edge: { micros: row.page_micros, id: row.source_id }, key: row.name }),
				CELL_FIELD_FIND_REVERSE_CURSOR_GRAMMAR.tags[0]!,
				'name'
			);
		}
		return {
			rows: page.rows,
			next_cursor: page.next_cursor,
			...(far_ends.cells ? { cells: far_ends.cells } : {})
		};
	};

	return [
		rpc_action(cell_field_set_action_spec, set_handler),
		rpc_action(cell_field_remove_action_spec, remove_handler),
		rpc_action(cell_field_find_action_spec, find_handler)
	];
};
