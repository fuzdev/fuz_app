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
 * - `cell_find` — anyone, for the cells they may view. A caller with no acting actor
 *   sees public cells only, and is refused the `created_by` and `shared_with` filters.
 * - `cell_clone` — an acting actor who can view the source. Each cell it writes passes
 *   `validate_data` and `authorize_create` as a parentless `cell_create` does, and one
 *   refused refuses the whole clone. Each is private, whatever its source.
 *
 * Rules the verbs share:
 *
 * - A missing cell and one below the level the verb needs answer the same
 *   `cell_not_found` 404, so a private cell's existence doesn't leak. The narrower
 *   refusals (a `path`, a `visibility` change, a denied create, a fact ref) are 403s.
 * - A `cell_update` with `data` or `path` is a content write: it moves the cell's
 *   `revision`, `updated_at` and `updated_by` together, under its row lock
 *   (`lock_editable_cell`), as the field and item verbs do for the cell they write.
 *   A patch of `visibility` alone and a delete move none of the three. The audit row
 *   names who made one; a `cell_update` row doesn't say what it changed.
 * - `cell_update`, whatever it patches, and the field and item writes refuse an
 *   `expected_revision` that isn't the revision of the cell they write (409
 *   `cell_revision_conflict`), once the caller is known to edit it.
 * - A `cell_create` or `cell_clone` with a `nonce` derives its cell's id
 *   (`auth/cell_derived_id.ts`) and looks for it before its other checks. A repeat makes
 *   and audits nothing, and answers the cell the first one made with `created: false`, or
 *   the 409 `cell_nonce_spent` when the caller can't view it now.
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
	cell_find_action_spec,
	cell_clone_action_spec,
	ERROR_CELL_PATH_ADMIN_ONLY,
	ERROR_CELL_NONCE_SPENT,
	ERROR_CELL_PATH_TAKEN,
	ERROR_CELL_VISIBILITY_MANAGE_ONLY,
	ERROR_CELL_GET_REQUIRES_ID_OR_PATH,
	ERROR_CELL_KIND_EMPTY,
	ERROR_CELL_CLONE_TOO_LARGE,
	ERROR_CELL_CREATE_FORBIDDEN,
	ERROR_CELL_FIND_CREATED_BY_REQUIRES_AUTH,
	ERROR_CELL_FIND_SHARED_WITH_REQUIRES_AUTH,
	ERROR_CELL_FIND_IDS_TOO_LARGE,
	ERROR_CELL_FIND_IDS_UNPAGED,
	CELL_FIND_LIMIT_DEFAULT,
	CELL_FIND_CURSOR_GRAMMAR,
	CELL_FIND_LIMIT_MAX,
	CELL_CLONE_DATA_BYTES_MAX,
	CELL_FIND_DATA_BYTES_MAX,
	CELL_RELATIONS_BUNDLE_LIMIT,
	type CellCreateInput,
	type CellCreateOutput,
	type CellGetInput,
	type CellGetOutput,
	type CellUpdateInput,
	type CellUpdateOutput,
	type CellDeleteInput,
	type CellDeleteOutput,
	type CellFindInput,
	type CellFindOutput,
	type CellCloneInput,
	type CellCloneOutput
} from './cell_action_specs.ts';
import { type CellJson, type CellPath } from './cell_json_schema.ts';
import {
	query_cell_create,
	query_cell_create_with_id,
	query_cell_for_caller,
	query_cell_get,
	query_cell_id_by_path,
	query_cell_update,
	query_cell_delete,
	query_cell_lock_for_write,
	query_cell_find,
	query_cell_data_bytes,
	query_cell_load_many_in_order,
	query_cell_load_many_within,
	cell_find_order_tag,
	type CellCreateQueryInput,
	type CellRow
} from '../db/cell_queries.ts';
import { encode_find_page_cursor, parse_find_page_cursor } from '../db/find_page.ts';
import { ERROR_CURSOR_INVALID } from '../http/error_schemas.ts';
import { count_json_tokens } from '../http/json_text.ts';
import { query_cell_grants_for_caller_in_cells } from '../db/cell_grant_queries.ts';
import {
	query_cell_field_find_for_source,
	query_cell_field_set
} from '../db/cell_field_queries.ts';
import { query_cell_item_insert, query_cell_item_find_for_list } from '../db/cell_item_queries.ts';
import {
	cell_access_edits,
	cell_caller_from_auth,
	type CellAccess,
	type CellCaller
} from '../db/cell_access_sql.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import {
	cell_nonce_is_used,
	cell_not_found_error,
	emit_cell_audit,
	reject_kind_in_data,
	lock_editable_cell,
	require_manageable_cell,
	require_viewable_cell,
	validate_cell_data,
	type CellDataValidator
} from './cell_action_helpers.ts';
import { derive_cell_clone_id, derive_cell_create_id } from './cell_derived_id.ts';
import { require_new_refs_held } from './cell_ref_admission.ts';
import { to_cell_grant_json } from './cell_grant_actions.ts';
import { to_cell_field_json } from './cell_field_actions.ts';
import { to_cell_item_json } from './cell_item_actions.ts';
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
 * (409) reason. `path` is the only unique constraint a cell write can violate
 * (a random id doesn't collide, and `query_cell_create_with_id` answers a taken
 * derived one), so a `23505` on a path-bearing write is unambiguously a path
 * collision. With a `nonce`, the cell that has the path can be the request's own, made
 * by a copy of it in flight at once: a resend answers that cell.
 */
const path_taken_error = (): ReturnType<typeof jsonrpc_errors.conflict> =>
	jsonrpc_errors.conflict('cell.path is already taken', { reason: ERROR_CELL_PATH_TAKEN });

/**
 * A cell row as a caller at `access` sees it on the wire: `updated_by` is
 * `null` below edit and `grant_count` below manage, so who last edited a cell
 * and how many grants it carries are told only to those who could act on
 * them. `created_by` stays, as the byline. Twin of the Rust `to_cell_json`.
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
 * The far-end cells of a relation find's page (`with_cells`), and how many edges the
 * page keeps so that every one of them has its cell.
 *
 * Each cell comes once, in the order the edges first name it, projected for `caller`
 * (`to_cell_json`). One deleted, or hidden from `caller`, is left out, though the page's
 * edges may still name it. The page ends before the first edge whose cell would take the
 * cells' `data` past `CELL_FIND_DATA_BYTES_MAX`, and keeps at least one edge. Twin of the
 * Rust `far_end_cells`.
 *
 * @param rows - the edges read, in the page's order, which may run past `limit`
 * @param limit - the most edges the page holds
 * @param to_far_end - the id of an edge's far end
 * @returns `limit` is what to build the page with (`to_find_page_natural`)
 */
export const query_far_end_cells_json = async <R>(
	deps: QueryDeps,
	caller: CellCaller,
	rows: ReadonlyArray<R>,
	limit: number,
	to_far_end: (row: R) => Uuid
): Promise<{ cells: Array<CellJson>; limit: number }> => {
	const far_ends = rows.slice(0, limit).map(to_far_end);
	const loaded = await query_cell_load_many_in_order(
		deps,
		caller,
		far_ends,
		CELL_FIND_DATA_BYTES_MAX
	);
	const next_id = loaded.at(-1)?.page_next_id ?? null;
	return {
		cells: loaded.map((r) => to_cell_json(r, r.access)),
		// an edge before it names the first cell loaded, so this is never 0
		limit: next_id === null ? limit : far_ends.indexOf(next_id)
	};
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
 * adds the grant, field, item, and audit verbs.
 */
export const create_cell_actions = (
	deps: CellActionDeps,
	options: CellActionsOptions
): Array<RpcAction> => {
	const { validate_data, authorize_create } = deps;
	const { roles } = options;

	const validate_data_or_throw = (kind: string | null, data: CellData): void =>
		validate_cell_data(validate_data, kind, data);

	/**
	 * What a repeat of a `nonce` answers, on a create and on a clone: the cell as any
	 * reader of it would read it now, at the caller's level.
	 *
	 * A miss isn't the `cell_not_found` 404, which on a create or a clone says that
	 * nothing was made. The id takes in the caller's actor, so the 409 tells them of no
	 * cell but one they made.
	 */
	const answer_repeat = async (
		ctx: ActionActorContext,
		auth: RequestActorContext,
		id: Uuid
	): Promise<{ cell: CellJson; created: false }> => {
		const read = await query_cell_for_caller(ctx, auth, id);
		if (!read || read.access === 'none') {
			throw jsonrpc_errors.conflict('cell nonce is already used', {
				reason: ERROR_CELL_NONCE_SPENT
			});
		}
		return { cell: to_cell_json(read.cell, read.access), created: false };
	};

	/** Insert the cell, answering `null` when `derived_id` is one a cell already has. */
	const insert_cell = (
		ctx: ActionActorContext,
		derived_id: Uuid | null,
		row: CellCreateQueryInput
	): Promise<CellRow | null> =>
		derived_id === null
			? query_cell_create(ctx, row)
			: query_cell_create_with_id(ctx, derived_id, row);

	const create_handler = async (
		input: CellCreateInput,
		ctx: ActionActorContext
	): Promise<CellCreateOutput> => {
		const auth = ctx.auth;
		// Before every check below: they decide whether a cell may be made.
		const derived_id =
			input.nonce !== undefined ? derive_cell_create_id(auth.actor.id, input.nonce) : null;
		if (derived_id !== null && (await cell_nonce_is_used(ctx, derived_id))) {
			return answer_repeat(ctx, auth, derived_id);
		}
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
		let row: CellRow | null;
		try {
			row = await insert_cell(ctx, derived_id, {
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
		// a request with the same nonce was in flight beside this one, and won
		if (row === null) return answer_repeat(ctx, auth, derived_id!);
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_create', cell_mutation_metadata(row));
		// the creator owns the cell it made
		return { cell: to_cell_json(row, 'manage'), created: true };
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
		const [fields, items] = await Promise.all([
			query_cell_field_find_for_source(ctx, caller, row.id, {
				limit: CELL_RELATIONS_BUNDLE_LIMIT + 1
			}),
			query_cell_item_find_for_list(ctx, caller, row.id, {
				limit: CELL_RELATIONS_BUNDLE_LIMIT + 1
			})
		]);
		const can_edit = cell_access_edits(read.access);
		const can_grant = read.access === 'manage';
		const fields_truncated = fields.length > CELL_RELATIONS_BUNDLE_LIMIT;
		const fields_visible = fields_truncated ? fields.slice(0, CELL_RELATIONS_BUNDLE_LIMIT) : fields;
		const items_truncated = items.length > CELL_RELATIONS_BUNDLE_LIMIT;
		const items_visible = items_truncated ? items.slice(0, CELL_RELATIONS_BUNDLE_LIMIT) : items;
		return {
			cell: to_cell_json(row, read.access),
			fields: fields_visible.map(to_cell_field_json),
			fields_truncated,
			items: items_visible.map(to_cell_item_json),
			items_truncated,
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
		// 404 mask), and hold the row's revision to the one the caller expects.
		// Every check below reads the locked row and that level.
		const { cell, access } = await lock_editable_cell(
			ctx,
			auth,
			input.cell_id,
			input.expected_revision
		);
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
		// A patch of `visibility` alone, or of nothing, is no content write, so it
		// leaves the last writer.
		const content_write = input.data !== undefined || path_provided;
		let updated: CellRow | null;
		try {
			updated = await query_cell_update(ctx, input.cell_id, {
				data: input.data && cell_data_to_json(input.data),
				visibility: input.visibility,
				path: input.path,
				updated_by: content_write ? auth.actor.id : undefined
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
		const deleted = await query_cell_delete(ctx, input.cell_id);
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
	 * Gate one cell a clone writes, and answer what to insert: a private cell owned by
	 * the caller, with its source's `kind`, no parent and no `path`. The insert is
	 * `clone_handler`'s. `data` is the source's, with the root's patch merged.
	 *
	 * The row passes `validate_data`, `authorize_create`, and the ref gate, in
	 * `cell_create`'s order, so a caller denied creating a kind can't clone a cell of it
	 * into one they own. The ref gate admits the refs of the row's own source, so only a
	 * ref the patch adds has to be held.
	 */
	const admit_cloned_cell = async (
		ctx: ActionContext | ActionActorContext,
		source: CellRow,
		auth: RequestActorContext,
		data: CellData
	): Promise<CellCreateQueryInput> => {
		validate_data_or_throw(source.kind, data);
		if (authorize_create) {
			const verdict = await authorize_create.authorize(
				auth,
				{
					kind: source.kind,
					data,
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
		await require_new_refs_held(ctx, auth, source.refs, cell_data_to_json(data));
		return {
			data: cell_data_to_json(data),
			kind: source.kind,
			// never the source's: the caller opens a copy with a `cell_update`
			visibility: 'private',
			path: null,
			created_by: auth.actor.id
		};
	};

	/** The data a clone of `source` stores: a shallow merge, the patch's keys winning. */
	const merge_clone_data = (source: CellRow, patch: CellData | undefined): CellData =>
		patch !== undefined ? { ...source.data, ...patch } : source.data;

	/**
	 * Whether a clone may write a cell of this `data`: one of no more JSON tokens than a
	 * request may hold, which is what a cell written in one costs to read. A cell grown a
	 * patch at a time would pass the byte bound and still cost many times that.
	 */
	const clone_data_tokens_fit = (data: CellData): boolean =>
		count_json_tokens(JSON.stringify(data)) !== null;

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
		// Before every check below: they decide whether a clone may be made.
		const derived_id =
			input.nonce !== undefined
				? derive_cell_clone_id(auth.actor.id, input.original_id, input.nonce)
				: null;
		if (derived_id !== null && (await cell_nonce_is_used(ctx, derived_id))) {
			return answer_repeat(ctx, auth, derived_id);
		}
		const { cell: source } = await require_viewable_cell(ctx, auth, input.original_id);

		// A patch is wire-supplied `data` — reject a stray `kind` (kind is the
		// immutable top-level column; the clone inherits `source.kind`).
		if (input.with_data_patch !== undefined) reject_kind_in_data(input.with_data_patch);

		const deep = input.deep === true;
		// Strict target-visibility: only edges whose target the caller may view
		// are read. `cell_field_set` and `cell_item_insert` gate the target on
		// view, so copying the rest would make clone a side door to
		// owning edges into private cells. The bound is on those alone, one read
		// past it: counting the raw edges would leak that some are hidden.
		const caller = cell_caller_from_auth(auth);
		const edges_limit = { limit: CELL_RELATIONS_BUNDLE_LIMIT + 1 };
		const source_fields = await query_cell_field_find_for_source(
			ctx,
			caller,
			source.id,
			edges_limit
		);
		const source_items = await query_cell_item_find_for_list(ctx, caller, source.id, edges_limit);
		if (
			source_fields.length > CELL_RELATIONS_BUNDLE_LIMIT ||
			source_items.length > CELL_RELATIONS_BUNDLE_LIMIT
		) {
			throw cell_clone_too_large_error();
		}
		const root_data = merge_clone_data(source, input.with_data_patch);
		if (!clone_data_tokens_fit(root_data)) throw cell_clone_too_large_error();
		const root_bytes = await query_cell_data_bytes(ctx, cell_data_to_json(root_data));
		if (root_bytes > CELL_CLONE_DATA_BYTES_MAX) throw cell_clone_too_large_error();
		// Deep mode: bulk-load the item cells once (not a per-item get in
		// the loop). Every item weighs, not every distinct cell, since a cell
		// held at two positions is copied twice. Shallow mode copies edges and needs
		// no row loads.
		const item_cells = new Map<string, CellRow>();
		if (deep) {
			const item_cell_rows = await query_cell_load_many_within(
				ctx,
				caller,
				source_items.map((i) => i.item_id),
				CELL_CLONE_DATA_BYTES_MAX - root_bytes
			);
			if (item_cell_rows === null) throw cell_clone_too_large_error();
			for (const cell of item_cell_rows) {
				if (!clone_data_tokens_fit(cell.data)) throw cell_clone_too_large_error();
				item_cells.set(cell.id, cell);
			}
		}

		// The dispatcher runs the handler in one transaction (the spec's `side_effects`),
		// so a failure below rolls back every write.
		const cloned_root = await insert_cell(
			ctx,
			derived_id,
			await admit_cloned_cell(ctx, source, auth, root_data)
		);
		// a request with the same nonce was in flight beside this one, and won: it wrote
		// the fields and the items too
		if (cloned_root === null) return answer_repeat(ctx, auth, derived_id!);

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

		// Items: deep clones each item cell and re-attaches it at the
		// source position (the clone's `(list_id, position)` slot is fresh, so
		// nothing collides); shallow copies the edge, sharing both `item_id`
		// and `position`.
		let cloned_item_count = 0;
		for (const item of source_items) {
			let item_id = item.item_id;
			if (deep) {
				// absent: deleted, or hidden from the caller, since the item read.
				// Dropped silently, as a hidden item is.
				const cell = item_cells.get(item.item_id);
				if (cell === undefined) continue;
				item_id = (
					await query_cell_create(ctx, await admit_cloned_cell(ctx, cell, auth, cell.data))
				).id;
				cloned_item_count++;
			}
			await query_cell_item_insert(ctx, {
				list_id: cloned_root.id,
				position: item.position,
				item_id
			});
		}

		await emit_cell_audit(ctx, deps.audit, auth, 'cell_clone', {
			original_id: source.id,
			new_id: cloned_root.id,
			deep,
			item_count: cloned_item_count,
			...(source.kind !== null ? { kind: source.kind } : {})
		} satisfies CellCloneAuditMetadata);
		// the caller owns the clone it made
		return { cell: to_cell_json(cloned_root, 'manage'), created: true };
	};

	const find_handler = async (
		input: CellFindInput,
		ctx: ActionContext
	): Promise<CellFindOutput> => {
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
			throw jsonrpc_errors.invalid_params('cell_find ids is not paged', {
				reason: ERROR_CELL_FIND_IDS_UNPAGED
			});
		}
		// A caller with no acting actor — unauthenticated, or account-grain (an
		// account with several actors naming none) — is the anonymous caller.
		// `created_by` from one would probe actor ids ("does actor X have any
		// public cells?"), and `shared_with: 'me'` resolves to the acting actor's
		// grants, so both need an actor.
		const actor_less = auth === null || auth.actor === null;
		if (actor_less && input.created_by !== undefined) {
			throw jsonrpc_errors.invalid_params('cell_find created_by requires authentication', {
				reason: ERROR_CELL_FIND_CREATED_BY_REQUIRES_AUTH
			});
		}
		if (actor_less && input.shared_with !== undefined) {
			throw jsonrpc_errors.invalid_params('cell_find shared_with requires authentication', {
				reason: ERROR_CELL_FIND_SHARED_WITH_REQUIRES_AUTH
			});
		}
		// A cursor is a position in the order that minted it, named by its tag:
		// under another order it is no position, and refused.
		const order_by = input.order_by ?? 'created_at';
		const order_direction = input.order_direction ?? 'desc';
		const order_tag = cell_find_order_tag(order_by, order_direction);
		const parsed =
			input.cursor != null ? parse_find_page_cursor(input.cursor, CELL_FIND_CURSOR_GRAMMAR) : null;
		const after = parsed?.tag === order_tag ? parsed.position : null;
		if (input.cursor != null && after === null) {
			throw jsonrpc_errors.invalid_params('cell_find cursor names another order', {
				reason: ERROR_CURSOR_INVALID
			});
		}
		const caller = cell_caller_from_auth(auth);
		// A batch names at most `CELL_FIND_LIMIT_MAX` ids, so the limit never cuts
		// one. The byte bound can, and then it is refused below.
		const limit = ids_batch ? CELL_FIND_LIMIT_MAX : (input.limit ?? CELL_FIND_LIMIT_DEFAULT);
		const rows = await query_cell_find(ctx, {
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
			limit: limit + 1,
			data_bytes_max: CELL_FIND_DATA_BYTES_MAX
		});
		const page = rows.slice(0, limit);
		// The last row kept names the one after it when the limit or the byte bound
		// ended the page. The row count can't say: the bound can fall right at `limit`.
		const last = page.at(-1);
		const more = last !== undefined && last.page_next_id !== null;
		if (ids_batch && more) {
			throw jsonrpc_errors.invalid_params('cell_find ids names too much data for one answer', {
				reason: ERROR_CELL_FIND_IDS_TOO_LARGE
			});
		}
		let cell_grants: Record<string, Array<CellGrantJson>> | undefined;
		if (input.shared_with === 'me' && page.length > 0 && caller.kind === 'actor') {
			const grant_rows = await query_cell_grants_for_caller_in_cells(
				ctx,
				page.map((r) => r.id),
				caller
			);
			cell_grants = {};
			for (const g of grant_rows) {
				(cell_grants[g.cell_id] ??= []).push(to_cell_grant_json(g));
			}
		}
		return {
			rows: page.map((r) => to_cell_json(r, r.access)),
			next_cursor: more
				? encode_find_page_cursor({ micros: last.page_micros, id: last.id }, order_tag)
				: null,
			cell_grants
		};
	};

	return [
		rpc_action(cell_create_action_spec, create_handler),
		rpc_action(cell_get_action_spec, get_handler),
		rpc_action(cell_update_action_spec, update_handler),
		rpc_action(cell_delete_action_spec, delete_handler),
		rpc_action(cell_find_action_spec, find_handler),
		rpc_action(cell_clone_action_spec, clone_handler)
	];
};
