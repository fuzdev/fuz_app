/**
 * Cell-field RPC handlers.
 *
 * Three `request_response` actions bound to the specs in
 * `auth/cell_field_action_specs.ts`:
 *
 * - `cell_field_set` — admin / owner / editor-grant on `source` may set;
 *   `target` must be view-admitted, read under the source's row lock
 *   (`require_link_end_viewable`), so a caller can't link to a cell they
 *   couldn't otherwise see. Idempotent UPSERT on `(source_id, name)`.
 * - `cell_field_remove` — admin / owner / editor-grant on `source`.
 *   Idempotent: `removed: false` when no row matched. Answers by name, not
 *   target: an edge to a target the caller can't view removes as
 *   `removed: true`, since the field list is the source editor's. The target
 *   cell is untouched.
 * - `cell_field_list` — bidirectional, a page of up to `limit` fields
 *   whose other end the caller may view (filtered in SQL, before the
 *   limit). Forward (pass `source_id`) is gated on view of the source
 *   and pages the fields whose target is viewable (strict
 *   target-visibility). Reverse (pass `target_id`) has 2-layer authz: gate
 *   on view of the target first, then page the fields whose source is
 *   viewable.
 *
 * IDOR-mask 404s on cell-miss / cell-unviewable, mirroring the existence-
 * leak guards in `auth/cell_actions.ts` / `auth/cell_grant_actions.ts`.
 *
 * A field set, and a field remove that removes a row, is a content write to
 * the source: it moves the source's `revision`, under the source's row lock
 * (`lock_editable_cell`).
 *
 * Audit events `cell_field_set` / `cell_field_remove` carry IDs only — see
 * `auth/cell_field_audit_metadata.ts`.
 *
 * @module
 */

import {
	rpc_action,
	type ActionActorContext,
	type ActionContext,
	type RpcAction
} from '../actions/action_types.ts';
import { CELL_LIST_LIMIT_MAX } from './cell_action_specs.ts';
import { jsonrpc_errors } from '../http/jsonrpc_errors.ts';
import type { ActionFactoryDeps } from './deps.ts';

import {
	cell_field_set_action_spec,
	cell_field_remove_action_spec,
	cell_field_list_action_spec,
	type CellFieldSetInput,
	type CellFieldSetOutput,
	type CellFieldRemoveInput,
	type CellFieldRemoveOutput,
	type CellFieldListInput,
	type CellFieldListOutput,
	type CellFieldName,
	type CellFieldJson,
	ERROR_CELL_FIELD_LIST_REQUIRES_SOURCE_OR_TARGET,
	CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR,
	CELL_FIELD_LIST_REVERSE_CURSOR_GRAMMAR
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
	query_cell_field_set,
	query_cell_field_remove,
	query_cell_field_list_for_source,
	query_cell_field_list_for_target,
	type CellFieldRow
} from '../db/cell_field_queries.ts';
import type {
	CellFieldSetAuditMetadata,
	CellFieldRemoveAuditMetadata
} from './cell_field_audit_metadata.ts';

export const to_cell_field_json = (row: CellFieldRow): CellFieldJson => ({
	source_id: row.source_id,
	// `cell_field.name` is a DB-shape string, written only through
	// `cell_field_set`'s `CellFieldName`; brand it at the wire boundary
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
		await lock_editable_cell(ctx, auth, input.source_id);
		// Target must be view-admitted, read under the source's lock — otherwise
		// a caller could probe for the existence of private cells by trying to
		// point a field at them (and observe whether the call 404s vs. succeeds).
		await require_link_end_viewable(ctx, auth, input.target_id);
		const row = await query_cell_field_set(ctx, {
			source_id: input.source_id,
			name: input.name,
			target_id: input.target_id
		});
		await bump_cell_revision(ctx, input.source_id);
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_field_set', {
			source_id: row.source_id,
			name: row.name,
			target_id: row.target_id
		} satisfies CellFieldSetAuditMetadata);
		return { field: to_cell_field_json(row) };
	};

	const remove_handler = async (
		input: CellFieldRemoveInput,
		ctx: ActionActorContext
	): Promise<CellFieldRemoveOutput> => {
		const auth = ctx.auth;
		await lock_editable_cell(ctx, auth, input.source_id);
		const removed = await query_cell_field_remove(ctx, input.source_id, input.name);
		if (removed) {
			await bump_cell_revision(ctx, input.source_id);
			await emit_cell_audit(ctx, deps.audit, auth, 'cell_field_remove', {
				source_id: removed.source_id,
				name: removed.name,
				target_id: removed.target_id
			} satisfies CellFieldRemoveAuditMetadata);
		}
		return { ok: true, removed: removed !== null };
	};

	const list_handler = async (
		input: CellFieldListInput,
		ctx: ActionContext
	): Promise<CellFieldListOutput> => {
		const auth = ctx.auth;
		// exactly one endpoint — both optional on the wire, so the handler
		// holds the rule and names it in the reason
		if ((input.source_id === undefined) === (input.target_id === undefined)) {
			throw jsonrpc_errors.invalid_params('invalid params', {
				reason: ERROR_CELL_FIELD_LIST_REQUIRES_SOURCE_OR_TARGET
			});
		}
		// a cells answer is one cell read's worth at most, as an `ids` batch is
		if (
			input.with_cells === true &&
			input.limit !== undefined &&
			input.limit > CELL_LIST_LIMIT_MAX
		) {
			throw jsonrpc_errors.invalid_params(
				"cell_field_list with_cells pages at most cell_list's cap",
				{
					reason: ERROR_CELL_RELATION_LIST_WITH_CELLS_LIMIT
				}
			);
		}
		const forward = input.source_id !== undefined;
		// A cursor is a position in the direction that minted it, named by its
		// tag: in the other it is no position, and refused. A `null` cursor is
		// the first page.
		const grammar = forward
			? CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR
			: CELL_FIELD_LIST_REVERSE_CURSOR_GRAMMAR;
		const after =
			input.cursor != null ? parse_list_page_natural_cursor(input.cursor, grammar) : null;
		if (input.cursor != null && after === null) {
			throw jsonrpc_errors.invalid_params('cell_field_list cursor names another direction', {
				reason: ERROR_CURSOR_INVALID
			});
		}
		// an omitted limit is the default page, either direction
		const limit = input.limit ?? CELL_RELATION_LIST_LIMIT_DEFAULT;
		const caller = cell_caller_from_auth(auth);
		let page: ListPage<CellFieldJson>;
		let far_ends: Array<Uuid>;
		if (forward) {
			// Forward listing: gate on view of the source, then page the fields
			// whose target the caller may view (strict target-visibility, in SQL
			// before the limit).
			const { cell: source } = await require_viewable_cell(ctx, auth, input.source_id!);
			const rows = await query_cell_field_list_for_source(ctx, caller, source.id, {
				// one past the page, to learn whether a next one exists
				limit: limit + 1,
				name_after: after?.position.key
			});
			page = to_list_page_natural(
				rows,
				limit,
				to_cell_field_json,
				(row) => ({ edge: null, key: row.name }),
				CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR.tags[0]!,
				'name'
			);
			far_ends = page.items.map((f) => f.target_id);
		} else {
			// Reverse listing: 2-layer authz. First, view of the target.
			// Without this, the count of returned rows leaks "at least N
			// viewable cells link to this private target."
			const { cell: target } = await require_viewable_cell(ctx, auth, input.target_id!);
			// Then page the fields whose source the caller may view — filtered in
			// SQL before the limit, so hidden sources never crowd out visible ones.
			const edge = after?.position.edge;
			const rows = await query_cell_field_list_for_target(ctx, caller, target.id, {
				limit: limit + 1,
				after: edge ? { edge, name: after!.position.key } : undefined
			});
			page = to_list_page_natural(
				rows,
				limit,
				to_cell_field_json,
				(row) => ({ edge: { micros: row.page_micros, id: row.source_id }, key: row.name }),
				CELL_FIELD_LIST_REVERSE_CURSOR_GRAMMAR.tags[0]!,
				'name'
			);
			far_ends = page.items.map((f) => f.source_id);
		}
		return {
			items: page.items,
			next_cursor: page.next_cursor,
			...(input.with_cells ? { cells: await query_far_end_cells_json(ctx, caller, far_ends) } : {})
		};
	};

	return [
		rpc_action(cell_field_set_action_spec, set_handler),
		rpc_action(cell_field_remove_action_spec, remove_handler),
		rpc_action(cell_field_list_action_spec, list_handler)
	];
};
