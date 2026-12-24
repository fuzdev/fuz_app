/**
 * The handlers of the generic cell verbs, bound to the specs in
 * `auth/cell_action_specs.ts`. App vocabulary, such as a kind's shape, stays out:
 * it is the consumer's `validate_data`.
 *
 * Who may call each verb, by the caller's level on the cell (`CellAccess`):
 *
 * - `cell_create` — any acting actor, who owns the cell (`created_by`). A parent has
 *   to be one the caller can view, and a mounted `authorize_create` narrows it further.
 *   A non-`null` `path` is admin-only.
 * - `cell_get` — view, so anyone for a public cell.
 * - `cell_update` — edit. A `path`, `null` included, is admin-only, and changing
 *   `visibility` needs manage.
 * - `cell_delete` — manage (admin or owner), so an editor-grant holder edits a cell but
 *   can't delete it. A delete can't be undone, ends every grant's access and the
 *   owner's, and on a scope's cell tears the scope down.
 * - `cell_list` — anyone, for the cells they may view. A caller with no acting actor
 *   sees public cells only, and is refused the `created_by` and `shared_with` filters.
 * - `cell_clone` — an acting actor who can view the source. Each cell it writes passes
 *   `validate_data` and `authorize_create` as a parentless `cell_create` does, and one
 *   refused refuses the whole clone.
 *
 * Rules the verbs share:
 *
 * - A missing cell and one below the level the verb needs answer the same
 *   `cell_not_found` 404, so a private cell's existence doesn't leak. The narrower
 *   refusals (a `path`, a `visibility` change, a denied create, a fact ref) are 403s.
 * - A `cell_update` with `data` or `path` moves the cell's `revision`, under its row
 *   lock (`lock_editable_cell`), as the field and member verbs do for the cell they
 *   write.
 * - A cell is answered as the caller's level sees it (`to_cell_json`).
 * - A fact ref that `data` introduces has to be one the acting actor holds, unless a
 *   global admin writes it (`auth/cell_ref_admission.ts`).
 * - A create, update, delete, and clone each write one cell audit row in the request's
 *   transaction. Register the event types with `cell_audit_events`.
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
import { has_scoped_role, type RequestActorContext } from './request_context.ts';
import { ROLE_ADMIN, ROLE_GRANT_SCOPE_DESTROYED_REASON, type RoleRegistry } from './role_schema.ts';
import {
	query_role_grant_revoke_for_scope,
	query_scope_lock_exclusive,
	type RevokeForScopeResult
} from './role_grant_queries.ts';
import { cell_kind_is_scope } from './grant_scope.ts';
import { emit_scope_teardown_audits } from './role_grant_offer_actions.ts';
import type { ActionFactoryDeps } from './deps.ts';
import type { Uuid } from '../primitive_schemas.ts';

import {
	cell_create_action_spec,
	cell_get_action_spec,
	cell_update_action_spec,
	cell_delete_action_spec,
	cell_list_action_spec,
	cell_clone_action_spec,
	ERROR_CELL_PATH_ADMIN_ONLY,
	ERROR_CELL_PATH_TAKEN,
	ERROR_CELL_VISIBILITY_MANAGE_ONLY,
	ERROR_CELL_GET_REQUIRES_ID_OR_PATH,
	ERROR_CELL_KIND_EMPTY,
	ERROR_CELL_CLONE_TOO_LARGE,
	ERROR_CELL_CREATE_FORBIDDEN,
	ERROR_CELL_LIST_CREATED_BY_REQUIRES_AUTH,
	ERROR_CELL_LIST_SHARED_WITH_REQUIRES_AUTH,
	ERROR_CELL_LIST_IDS_UNPAGED,
	CELL_LIST_LIMIT_DEFAULT,
	CELL_LIST_CURSOR_GRAMMAR,
	CELL_LIST_LIMIT_MAX,
	CELL_CLONE_DATA_BYTES_MAX,
	CELL_RELATIONS_BUNDLE_LIMIT,
	type CellCreateInput,
	type CellCreateOutput,
	type CellGetInput,
	type CellGetOutput,
	type CellUpdateInput,
	type CellUpdateOutput,
	type CellDeleteInput,
	type CellDeleteOutput,
	type CellListInput,
	type CellListOutput,
	type CellCloneInput,
	type CellCloneOutput
} from './cell_action_specs.ts';
import { type CellJson, type CellPath } from './cell_json_schema.ts';
import {
	query_cell_create,
	query_cell_for_caller,
	query_cell_get,
	query_cell_id_by_path,
	query_cell_update,
	query_cell_delete,
	query_cell_lock_for_write,
	query_cell_list,
	query_cell_data_bytes,
	query_cell_load_many_within,
	cell_list_order_tag,
	type CellRow
} from '../db/cell_queries.ts';
import { parse_list_page_cursor, to_list_page } from '../db/list_page.ts';
import { ERROR_CURSOR_INVALID } from '../http/error_schemas.ts';
import { query_cell_grants_for_caller_in_cells } from '../db/cell_grant_queries.ts';
import {
	query_cell_field_list_for_source,
	query_cell_field_set
} from '../db/cell_field_queries.ts';
import {
	query_cell_member_insert,
	query_cell_member_list_for_list
} from '../db/cell_member_queries.ts';
import {
	cell_access_edits,
	cell_caller_from_auth,
	type CellAccess,
	type CellCaller
} from '../db/cell_access_sql.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import {
	cell_not_found_error,
	emit_cell_audit,
	reject_kind_in_data,
	lock_editable_cell,
	require_manageable_cell,
	require_viewable_cell,
	validate_cell_data,
	type CellDataValidator
} from './cell_action_helpers.ts';
import { require_new_refs_held } from './cell_ref_admission.ts';
import { to_cell_grant_json } from './cell_grant_actions.ts';
import { to_cell_field_json } from './cell_field_actions.ts';
import { to_cell_member_json } from './cell_member_actions.ts';
import type { CellGrantJson } from './cell_grant_action_specs.ts';
import type { CellAuditMetadata, CellCloneAuditMetadata } from './cell_audit_metadata.ts';
import { cell_data_to_json, type CellData } from './cell_data_schema.ts';
import type { CellCreateAuthorize } from './cell_create_authorize.ts';

export type CellActionDeps = ActionFactoryDeps & {
	/**
	 * Checks the shape of `data` against the cell's `kind` before it is stored, on a
	 * create, on an update carrying `data`, and for every cell a clone writes, the patch
	 * merged. So stored `data` that a newer validator refuses fails a clone, unless the
	 * patch fixes it. Omitted, any `data` passes.
	 *
	 * It accepts or throws, and must not mutate `data`, which is what gets stored. A
	 * thrown `SchemaError` (`parse_or_throw`) becomes `invalid_params`. To give a reason,
	 * throw `jsonrpc_errors.invalid_params` with one.
	 */
	validate_data?: CellDataValidator;
	/**
	 * Asked on every create, and for every cell a clone writes. Required, so that a mount
	 * can't leave the gate off by omission: `undefined` lets any acting actor create.
	 */
	authorize_create: CellCreateAuthorize | undefined;
};

/**
 * Translate the `idx_cell_path_unique` violation into a clean `conflict`
 * (409) reason. `path` is the only unique constraint a cell write can hit
 * (the id is a server-generated UUID), so a `23505` on a path-bearing
 * write is unambiguously a path collision.
 */
const path_taken_error = (): ReturnType<typeof jsonrpc_errors.conflict> =>
	jsonrpc_errors.conflict('cell.path is already taken', { reason: ERROR_CELL_PATH_TAKEN });

/**
 * A cell row as a caller at `access` sees it on the wire: `updated_by` is
 * `null` below edit and `grant_count` below manage, so who last edited a cell
 * and how many grants it carries are told only to those who could act on
 * them. `created_by` stays, as the byline. Twin of the Rust `cell_to_value`.
 */
export const to_cell_json = (row: CellRow, access: CellAccess): CellJson => ({
	id: row.id,
	path: row.path as CellPath | null,
	data: row.data,
	kind: row.kind,
	visibility: row.visibility,
	refs: row.refs,
	parent_id: row.parent_id,
	root_id: row.root_id,
	revision: row.revision,
	created_by: row.created_by,
	updated_by: cell_access_edits(access) ? row.updated_by : null,
	created_at: row.created_at,
	updated_at: row.updated_at,
	deleted_at: row.deleted_at,
	grant_count: access === 'manage' ? row.grant_count : null
});

/**
 * The far-end cells of a relation list's page (`with_cells`), each once, in the
 * order `ids` first names it, projected for `caller` (`to_cell_json`). One
 * deleted, or hidden from `caller`, is left out, though the page's edges may still
 * name it. Twin of the Rust `far_end_cells`.
 *
 * @param ids - the page's far ends, in edge order, repeats allowed
 */
export const query_far_end_cells_json = async (
	deps: QueryDeps,
	caller: CellCaller,
	ids: ReadonlyArray<Uuid>
): Promise<Array<CellJson>> => {
	const distinct = [...new Set(ids)];
	if (distinct.length === 0) return [];
	const rows = await query_cell_list(deps, { ids: distinct, caller, limit: distinct.length });
	const by_id = new Map(rows.map((r) => [r.id, r]));
	const cells: Array<CellJson> = [];
	for (const id of distinct) {
		const row = by_id.get(id);
		if (row) cells.push(to_cell_json(row, row.access));
	}
	return cells;
};

const cell_mutation_metadata = (row: CellRow): CellAuditMetadata => ({
	cell_id: row.id,
	...(row.kind !== null ? { kind: row.kind } : {}),
	...(row.path !== null ? { path: row.path } : {})
});

export interface CellActionsOptions {
	/**
	 * The registry the auth surface is built over. `cell_delete` reads its scope kinds:
	 * deleting a cell whose kind is a registered scope's (`create_cell_scope_kind`) tears
	 * that scope down. Twin of the Rust `CellSpecSetOptions.roles`.
	 */
	readonly roles: RoleRegistry;
}

/**
 * Create the generic cell RPC actions, `cell_clone` included. `create_all_cell_actions`
 * adds the grant, field, member, and audit verbs.
 */
export const create_cell_actions = (
	deps: CellActionDeps,
	options: CellActionsOptions
): Array<RpcAction> => {
	const { validate_data, authorize_create } = deps;
	const { roles } = options;

	const validate_data_or_throw = (kind: string | null, data: CellData): void =>
		validate_cell_data(validate_data, kind, data);

	const create_handler = async (
		input: CellCreateInput,
		ctx: ActionActorContext
	): Promise<CellCreateOutput> => {
		const auth = ctx.auth;
		// Path writes are admin-only. Reject before the insert so the audit
		// + DB are clean.
		if (
			input.path !== undefined &&
			input.path !== null &&
			!has_scoped_role(auth, ROLE_ADMIN, null)
		) {
			throw jsonrpc_errors.forbidden('cell.path is admin-only', {
				reason: ERROR_CELL_PATH_ADMIN_ONLY
			});
		}
		// `kind` is the top-level column — reject a stray copy inside `data`,
		// and reject an empty `kind` (a tag tags nothing — `null` is the typeless
		// state), so `kind` stays a clean `null | non-empty-string`. Both run
		// after the path-admin gate so an unauthorized caller sees that first.
		reject_kind_in_data(input.data);
		if (input.kind === '') {
			throw jsonrpc_errors.invalid_params(
				'cell.kind must not be empty (use null for a typeless cell)',
				{ reason: ERROR_CELL_KIND_EMPTY }
			);
		}
		const kind = input.kind ?? null;
		validate_data_or_throw(kind, input.data);
		const parent_id = input.parent_id ?? null;
		// Resolve `root_id` from the parent, mounted authorizer or not. A root other
		// than the parent is read for its liveness: a delete doesn't cascade, so a
		// live parent can sit under a deleted root. The reads take no lock, so a
		// delete of either that commits after them isn't caught.
		let root_id: Uuid | null = null;
		let parent_kind: string | null = null;
		if (parent_id !== null) {
			const { cell: parent } = await require_viewable_cell(ctx, auth, parent_id);
			parent_kind = parent.kind;
			root_id = parent.root_id ?? parent.id;
			if (root_id !== parent.id) {
				const root = await query_cell_get(ctx, root_id);
				if (!root) throw cell_not_found_error();
			}
		}
		if (authorize_create) {
			const verdict = await authorize_create.authorize(
				auth,
				{ kind, data: input.data, parent_id, parent_kind, root_id },
				ctx
			);
			if (!verdict.allow) {
				throw jsonrpc_errors.forbidden('cell creation is not permitted here', {
					reason: ERROR_CELL_CREATE_FORBIDDEN
				});
			}
		}
		// Possession-gated ref admission, the last gate before the write — every
		// ref is new on a create.
		await require_new_refs_held(ctx, auth, null, cell_data_to_json(input.data));
		let row: CellRow;
		try {
			row = await query_cell_create(ctx, {
				data: cell_data_to_json(input.data),
				kind,
				visibility: input.visibility,
				path: input.path ?? null,
				parent_id,
				root_id,
				created_by: auth.actor.id
			});
		} catch (err) {
			if (input.path != null && is_pg_unique_violation(err)) throw path_taken_error();
			throw err;
		}
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_create', cell_mutation_metadata(row));
		// the creator owns the cell it made
		return { cell: to_cell_json(row, 'manage') };
	};

	const get_handler = async (input: CellGetInput, ctx: ActionContext): Promise<CellGetOutput> => {
		// both optional on the wire, so the handler holds "id or path" and
		// names it in the reason (`id` wins when both are given)
		if (input.id === undefined && input.path === undefined) {
			throw jsonrpc_errors.invalid_params('cell_get requires id or path', {
				reason: ERROR_CELL_GET_REQUIRES_ID_OR_PATH
			});
		}
		const auth = ctx.auth;
		// a path resolves to its live cell's id, then reads as an id does
		const id = input.id !== undefined ? input.id : await query_cell_id_by_path(ctx, input.path!);
		// One read: the cell and the caller's level on it.
		const read = id === null ? null : await query_cell_for_caller(ctx, auth, id);
		if (!read || read.access === 'none') throw cell_not_found_error();
		const row = read.cell;
		// One row past the cap detects truncation without a count query.
		const caller = cell_caller_from_auth(auth);
		const [fields, members] = await Promise.all([
			query_cell_field_list_for_source(ctx, caller, row.id, {
				limit: CELL_RELATIONS_BUNDLE_LIMIT + 1
			}),
			query_cell_member_list_for_list(ctx, caller, row.id, {
				limit: CELL_RELATIONS_BUNDLE_LIMIT + 1
			})
		]);
		const can_edit = cell_access_edits(read.access);
		const can_grant = read.access === 'manage';
		const fields_truncated = fields.length > CELL_RELATIONS_BUNDLE_LIMIT;
		const fields_visible = fields_truncated ? fields.slice(0, CELL_RELATIONS_BUNDLE_LIMIT) : fields;
		const members_truncated = members.length > CELL_RELATIONS_BUNDLE_LIMIT;
		const members_visible = members_truncated
			? members.slice(0, CELL_RELATIONS_BUNDLE_LIMIT)
			: members;
		return {
			cell: to_cell_json(row, read.access),
			fields: fields_visible.map(to_cell_field_json),
			fields_truncated,
			members: members_visible.map(to_cell_member_json),
			members_truncated,
			can_edit,
			can_grant
		};
	};

	const update_handler = async (
		input: CellUpdateInput,
		ctx: ActionActorContext
	): Promise<CellUpdateOutput> => {
		const auth = ctx.auth;
		const path_provided = input.path !== undefined;
		// `path` writes are admin-only. Check before fetching so non-admins
		// can't probe for cell existence by varying `path` shape.
		if (path_provided && !has_scoped_role(auth, ROLE_ADMIN, null)) {
			throw jsonrpc_errors.forbidden('cell.path is admin-only', {
				reason: ERROR_CELL_PATH_ADMIN_ONLY
			});
		}
		// Gate on edit, lock the cell, and read the caller's level again under
		// the lock, so a grant revoked while the write waited refuses it (the
		// 404 mask). Every check below reads the locked row and that level.
		const { cell, access } = await lock_editable_cell(ctx, auth, input.cell_id);
		// Visibility writes are manage-tier only (admin / owner). An
		// editor-grant holder may edit `data` but cannot flip the cell's
		// visibility — that would let a delegated editor expose a private
		// cell or hide a public one. Gated on an actual change so a client
		// round-tripping the unchanged value isn't rejected.
		const visibility_refused =
			input.visibility !== undefined && input.visibility !== cell.visibility && access !== 'manage';
		if (visibility_refused) {
			throw jsonrpc_errors.forbidden('cell.visibility is manage-tier only', {
				reason: ERROR_CELL_VISIBILITY_MANAGE_ONLY
			});
		}
		// `data` replaces the whole, so what is checked is what gets stored.
		if (input.data !== undefined) {
			reject_kind_in_data(input.data);
			validate_data_or_throw(cell.kind, input.data);
			// Possession-gated ref admission against the locked row's refs: refs
			// the cell carries stay, whoever introduced them, and a write that
			// landed before the lock is the base. A write with no `data` writes no
			// refs and reads no holders.
			await require_new_refs_held(ctx, auth, cell.refs, cell_data_to_json(input.data));
		}
		let updated: CellRow | null;
		try {
			updated = await query_cell_update(ctx, input.cell_id, {
				data: input.data && cell_data_to_json(input.data),
				visibility: input.visibility,
				path: input.path,
				updated_by: auth.actor.id
			});
		} catch (err) {
			if (path_provided && input.path != null && is_pg_unique_violation(err)) {
				throw path_taken_error();
			}
			throw err;
		}
		if (!updated) {
			// The row is locked since `lock_editable_cell`, so no delete lands
			// first; the 404 mask if one ever does.
			throw cell_not_found_error();
		}
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_update', cell_mutation_metadata(updated));
		return { cell: to_cell_json(updated, access) };
	};

	const delete_handler = async (
		input: CellDeleteInput,
		ctx: ActionActorContext
	): Promise<CellDeleteOutput> => {
		const auth = ctx.auth;
		await require_manageable_cell(ctx, auth, input.cell_id);
		// The cell may be a scope (`create_cell_scope_kind`): take its scope
		// lock exclusive before the row, so a grant, an assign or an accept at
		// it either commits first or waits and reads it deleted. After the gate,
		// so a refused caller holds no lock; the read above locks no row.
		await query_scope_lock_exclusive(ctx, input.cell_id);
		// Then the cell's row, before the teardown's grant rows: a content write
		// holds the row and then share-locks its role grants before its commit,
		// so a teardown that took those grants first would wait on the row and
		// deadlock with it. The audit row is written from this read: a content
		// write can commit between the gate's read and the lock.
		const locked = await query_cell_lock_for_write(ctx, input.cell_id);
		if (!locked) {
			// Raced with another deleter.
			throw cell_not_found_error();
		}
		// A cell of a registered scope kind's cell kind is a scope: its delete is
		// the scope's teardown, every unrevoked grant at it revoked and every
		// pending offer superseded, in this transaction (the lock above is
		// re-entrant). A miss below throws, rolling it back.
		const teardown: RevokeForScopeResult | null =
			locked.kind !== null && cell_kind_is_scope(roles, locked.kind)
				? await query_role_grant_revoke_for_scope(
						ctx,
						input.cell_id,
						auth.actor.id,
						ROLE_GRANT_SCOPE_DESTROYED_REASON
					)
				: null;
		const deleted = await query_cell_delete(ctx, input.cell_id, { deleted_by: auth.actor.id });
		if (!deleted) {
			// The row is locked above, so no other delete lands first; the 404
			// mask if one ever does.
			throw cell_not_found_error();
		}
		if (teardown) {
			await emit_scope_teardown_audits(
				ctx,
				deps.audit,
				teardown,
				input.cell_id,
				ROLE_GRANT_SCOPE_DESTROYED_REASON
			);
		}
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_delete', cell_mutation_metadata(locked));
		return { ok: true, deleted: true };
	};

	/**
	 * Insert one cloned cell row, owned by the caller, parentless and with no `path`.
	 * It copies no fields or members: `clone_handler` does.
	 *
	 * The row passes `validate_data`, `authorize_create`, and the ref gate, in
	 * `cell_create`'s order, so a caller denied creating a kind can't clone a cell of it
	 * into one they own. The ref gate admits the refs of the row's own source, so only a
	 * ref the patch adds has to be held.
	 */
	const clone_one_cell_row = async (
		ctx: ActionContext | ActionActorContext,
		source: CellRow,
		auth: RequestActorContext,
		options: { patch_data?: CellData }
	): Promise<CellRow> => {
		const merged_data = merge_clone_data(source, options.patch_data);
		validate_data_or_throw(source.kind, merged_data);
		if (authorize_create) {
			const verdict = await authorize_create.authorize(
				auth,
				{
					kind: source.kind,
					data: merged_data,
					parent_id: null,
					parent_kind: null,
					root_id: null
				},
				ctx
			);
			if (!verdict.allow) {
				throw jsonrpc_errors.forbidden('cell creation is not permitted here', {
					reason: ERROR_CELL_CREATE_FORBIDDEN
				});
			}
		}
		await require_new_refs_held(ctx, auth, source.refs, cell_data_to_json(merged_data));
		return query_cell_create(ctx, {
			data: cell_data_to_json(merged_data),
			kind: source.kind,
			visibility: source.visibility,
			path: null,
			created_by: auth.actor.id
		});
	};

	/** The data a clone of `source` stores: a shallow merge, the patch's keys winning. */
	const merge_clone_data = (source: CellRow, patch: CellData | undefined): CellData =>
		patch !== undefined ? { ...source.data, ...patch } : source.data;

	/** The refusal of a clone past its bounds. */
	const cell_clone_too_large_error = () =>
		jsonrpc_errors.invalid_params('cell is too large to clone', {
			reason: ERROR_CELL_CLONE_TOO_LARGE
		});

	const clone_handler = async (
		input: CellCloneInput,
		ctx: ActionActorContext
	): Promise<CellCloneOutput> => {
		const auth = ctx.auth;
		const { cell: source } = await require_viewable_cell(ctx, auth, input.source_id);

		// A patch is wire-supplied `data` — reject a stray `kind` (kind is the
		// immutable top-level column; the clone inherits `source.kind`).
		if (input.with_data_patch !== undefined) reject_kind_in_data(input.with_data_patch);

		const deep = input.deep === true;
		// Strict target-visibility: only edges whose target the caller may view
		// are read. `cell_field_set` and `cell_member_insert` gate the target on
		// view, so copying the rest would make clone a side door to
		// owning edges into private cells. The bound is on those alone, one read
		// past it: counting the raw edges would leak that some are hidden.
		const caller = cell_caller_from_auth(auth);
		const edges_limit = { limit: CELL_RELATIONS_BUNDLE_LIMIT + 1 };
		const source_fields = await query_cell_field_list_for_source(
			ctx,
			caller,
			source.id,
			edges_limit
		);
		const source_members = await query_cell_member_list_for_list(
			ctx,
			caller,
			source.id,
			edges_limit
		);
		if (
			source_fields.length > CELL_RELATIONS_BUNDLE_LIMIT ||
			source_members.length > CELL_RELATIONS_BUNDLE_LIMIT
		) {
			throw cell_clone_too_large_error();
		}
		const root_bytes = await query_cell_data_bytes(
			ctx,
			cell_data_to_json(merge_clone_data(source, input.with_data_patch))
		);
		if (root_bytes > CELL_CLONE_DATA_BYTES_MAX) throw cell_clone_too_large_error();
		// Deep mode: bulk-load the member cells once (not a per-member get in
		// the loop). Every member weighs, not every distinct cell, since a cell
		// held at two positions is copied twice. Shallow mode copies edges and needs
		// no row loads.
		const member_cells = new Map<string, CellRow>();
		if (deep) {
			const member_rows = await query_cell_load_many_within(
				ctx,
				caller,
				source_members.map((m) => m.member_id),
				CELL_CLONE_DATA_BYTES_MAX - root_bytes
			);
			if (member_rows === null) throw cell_clone_too_large_error();
			for (const cell of member_rows) member_cells.set(cell.id, cell);
		}

		// The dispatcher runs the handler in one transaction (the spec's `side_effects`),
		// so a failure below rolls back every write.
		const cloned_root = await clone_one_cell_row(ctx, source, auth, {
			patch_data: input.with_data_patch
		});

		// Copy outgoing fields shallowly: the clone points at the same
		// targets the source did (fields are JSON references, not
		// contents). Cloning `foo` should not deep-clone `foo.author`.
		for (const f of source_fields) {
			await query_cell_field_set(ctx, {
				source_id: cloned_root.id,
				name: f.name,
				target_id: f.target_id
			});
		}

		// Members: deep clones each member cell and re-attaches it at the
		// source position (the clone's `(list_id, position)` slot is fresh, so
		// nothing collides); shallow copies the edge, sharing both `member_id`
		// and `position`.
		let cloned_member_count = 0;
		for (const member of source_members) {
			let member_id = member.member_id;
			if (deep) {
				// absent: deleted, or hidden from the caller, since the member read.
				// Dropped silently, as a hidden member is.
				const cell = member_cells.get(member.member_id);
				if (cell === undefined) continue;
				member_id = (await clone_one_cell_row(ctx, cell, auth, {})).id;
				cloned_member_count++;
			}
			await query_cell_member_insert(ctx, {
				list_id: cloned_root.id,
				position: member.position,
				member_id
			});
		}

		await emit_cell_audit(ctx, deps.audit, auth, 'cell_clone', {
			source_id: source.id,
			new_id: cloned_root.id,
			deep,
			member_count: cloned_member_count,
			...(source.kind !== null ? { kind: source.kind } : {})
		} satisfies CellCloneAuditMetadata);
		// the caller owns the clone it made
		return { cell: to_cell_json(cloned_root, 'manage') };
	};

	const list_handler = async (
		input: CellListInput,
		ctx: ActionContext
	): Promise<CellListOutput> => {
		const auth = ctx.auth;
		// An `ids` batch is never paged: a `limit` or `cursor` beside it would cut
		// the batch short with nothing saying so. A `null` cursor is the first page.
		const ids_batch = input.ids !== undefined;
		if (
			ids_batch &&
			(input.limit !== undefined ||
				input.cursor != null ||
				input.order_by !== undefined ||
				input.order_direction !== undefined)
		) {
			throw jsonrpc_errors.invalid_params('cell_list ids is not paged', {
				reason: ERROR_CELL_LIST_IDS_UNPAGED
			});
		}
		// A caller with no acting actor — unauthenticated, or account-grain (an
		// account with several actors naming none) — is the anonymous caller.
		// `created_by` from one would probe actor ids ("does actor X have any
		// public cells?"), and `shared_with: 'me'` resolves to the acting actor's
		// grants, so both need an actor.
		const actor_less = auth === null || auth.actor === null;
		if (actor_less && input.created_by !== undefined) {
			throw jsonrpc_errors.invalid_params('cell_list created_by requires authentication', {
				reason: ERROR_CELL_LIST_CREATED_BY_REQUIRES_AUTH
			});
		}
		if (actor_less && input.shared_with !== undefined) {
			throw jsonrpc_errors.invalid_params('cell_list shared_with requires authentication', {
				reason: ERROR_CELL_LIST_SHARED_WITH_REQUIRES_AUTH
			});
		}
		// A cursor is a position in the order that minted it, named by its tag:
		// under another order it is no position, and refused.
		const order_by = input.order_by ?? 'created_at';
		const order_direction = input.order_direction ?? 'desc';
		const order_tag = cell_list_order_tag(order_by, order_direction);
		const parsed =
			input.cursor != null ? parse_list_page_cursor(input.cursor, CELL_LIST_CURSOR_GRAMMAR) : null;
		const after = parsed?.tag === order_tag ? parsed.position : null;
		if (input.cursor != null && after === null) {
			throw jsonrpc_errors.invalid_params('cell_list cursor names another order', {
				reason: ERROR_CURSOR_INVALID
			});
		}
		const caller = cell_caller_from_auth(auth);
		// A batch names at most `CELL_LIST_LIMIT_MAX` ids, so it fits one page
		// of the cap whole.
		const limit = ids_batch ? CELL_LIST_LIMIT_MAX : (input.limit ?? CELL_LIST_LIMIT_DEFAULT);
		const rows = await query_cell_list(ctx, {
			ids: input.ids,
			kind: input.kind,
			visibility: input.visibility,
			ref: input.ref,
			created_by: input.created_by,
			path_prefix: input.path_prefix,
			root_id: input.root_id,
			parent_id: input.parent_id,
			caller,
			shared_with_caller_only: input.shared_with === 'me',
			order_by,
			order_direction,
			after,
			// one past the page, to learn whether a next one exists
			limit: limit + 1
		});
		const page = to_list_page(rows, limit, (r) => r, order_tag);
		let cell_grants: Record<string, Array<CellGrantJson>> | undefined;
		if (input.shared_with === 'me' && page.items.length > 0 && caller.kind === 'actor') {
			const grant_rows = await query_cell_grants_for_caller_in_cells(
				ctx,
				page.items.map((r) => r.id),
				caller
			);
			cell_grants = {};
			for (const g of grant_rows) {
				(cell_grants[g.cell_id] ??= []).push(to_cell_grant_json(g));
			}
		}
		return {
			items: page.items.map((r) => to_cell_json(r, r.access)),
			next_cursor: ids_batch ? null : page.next_cursor,
			cell_grants
		};
	};

	return [
		rpc_action(cell_create_action_spec, create_handler),
		rpc_action(cell_get_action_spec, get_handler),
		rpc_action(cell_update_action_spec, update_handler),
		rpc_action(cell_delete_action_spec, delete_handler),
		rpc_action(cell_list_action_spec, list_handler),
		rpc_action(cell_clone_action_spec, clone_handler)
	];
};
