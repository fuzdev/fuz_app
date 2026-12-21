/**
 * Generic cell RPC action handlers.
 *
 * The generic `request_response` actions bound to the specs in
 * `auth/cell_action_specs.ts`:
 *
 * - Mutations: `cell_create`, `cell_update`, `cell_delete`, `cell_clone`.
 * - Reads: `cell_get`, `cell_list`.
 *
 * Authorization model:
 *
 * - `cell_create` is authenticated at the spec level. The handler stamps
 *   `created_by` from `auth.actor.id`. `path` writes are admin-only —
 *   non-admin callers supplying `path` get `ERROR_CELL_PATH_ADMIN_ONLY`.
 * - `cell_get` is `optional` auth at the spec level. Per-row authorization
 *   on the one read (`query_cell_for_viewer`). Misses + unauthorized reads both 404,
 *   so private-cell existence doesn't leak through the wire. Bundled
 *   relations are filtered to viewable targets (strict target-visibility).
 * - `cell_update` is authenticated at the spec level with per-row
 *   edit enforcement (`lock_editable_cell`). `path` writes are admin-only;
 *   `visibility` writes require the manage tier.
 * - `cell_delete` is authenticated at the spec level with per-row
 *   manage enforcement (admin / owner, `require_manageable_cell`): an editor-grant holder
 *   edits a cell but can't delete it. A delete can't be undone, ends every
 *   grant's access and the owner's, and on a scope's cell tears the scope
 *   down.
 * - **Content writes.** `cell_update` carrying `data` or `path` moves the
 *   cell's `revision`, as the field and item verbs do for the cell they
 *   write through, each under the cell's row lock (`lock_editable_cell`).
 * - `cell_list` is `optional` auth at the spec level, a keyset page. The
 *   SQL-side visibility predicate in `query_cell_list` admits a caller with
 *   no acting actor to public-only rows and authed callers to owned +
 *   public + grant-admitted rows; admin sees all. SQL-side because
 *   post-filtering in JS would silently truncate pages. The handler rejects
 *   the `created_by` and `shared_with` filters for a caller with no acting
 *   actor (account-id enumeration guard), and a page field beside an `ids`
 *   batch.
 * - Every verb answering a cell projects it for the caller's level
 *   (`to_cell_json`): `updated_by` below edit and `grant_count` below manage
 *   are `null`.
 *
 * - `cell_create`, `cell_update`, and `cell_clone` gate the fact refs their
 *   `data` introduces on **possession**: a non-admin write may add a ref only
 *   to a fact its acting actor holds, else 403 `ERROR_CELL_REF_NOT_HELD` —
 *   answered from `fact_holder` rows alone, so it says nothing about whether a
 *   fact exists. Refs a cell (or a clone's source row) already carries stay
 *   admitted. The last gate before the write; see `auth/cell_ref_admission.ts`.
 *
 * Mutations emit `cell_create` / `cell_update` / `cell_delete` audit
 * events via `deps.audit.emit(...)`. The `AuditLogConfig` threaded through
 * the consumer's `audit_factory` (see `create_app_backend`) must declare
 * the cell event types (see `auth/cell_audit_metadata.ts`).
 *
 * App vocabulary (e.g., collection / entry kinds) lives in client-side
 * helpers and per-app `validate_data` deps — this layer is generic-only
 * by construction.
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
import type { Json } from '@fuzdev/fuz_util/json.ts';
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
	query_cell_for_viewer,
	query_cell_visible_ids,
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
	query_cell_item_insert,
	query_cell_item_list_for_parent
} from '../db/cell_item_queries.ts';
import {
	CELL_VIEWER_UNRESTRICTED,
	cell_access_edits,
	cell_viewer_from_auth,
	type CellAccess,
	type CellViewer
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
import { to_grant_json } from './cell_grant_actions.ts';
import { to_field_json } from './cell_field_actions.ts';
import { to_item_json } from './cell_item_actions.ts';
import type { GrantJson } from './cell_grant_action_specs.ts';
import type { CellAuditMetadata, CellCloneAuditMetadata } from './cell_audit_metadata.ts';
import type { CellData } from './cell_data_schema.ts';
import type { CellCreateAuthorize } from './cell_create_authorize.ts';

/**
 * Dependencies for `create_cell_actions`.
 *
 * `validate_data` is the optional sub-API hook for per-kind shape
 * validation (e.g., a collection/entry registry), the TS twin of the Rust
 * `CellDataValidator`. It is called as `(kind, data)` — `kind` is the cell's
 * top-level `kind` column, so it dispatches on it: the input's on create, the
 * existing cell's on an update carrying `data` (`kind` is write-once), the
 * source's for every row a clone writes (on the merged data). It accepts or
 * throws, never rewrites: the handler stores the caller's `data` as sent, and
 * it must not mutate it. A thrown `SchemaError`
 * (`parse_or_throw`) becomes the standard `invalid_params` JSON-RPC error so
 * per-kind validation failures surface to clients with code -32602 (not
 * -32603 / internal); throw a `JsonrpcError`
 * (`jsonrpc_errors.invalid_params` with a reason) to choose the reason. When
 * omitted, payloads pass through as-is.
 *
 * `authorize_create` is the create-gate hook (see `CellCreateAuthorize`),
 * asked on every create and every cell a clone writes. Required, `undefined`
 * when none is mounted — then create is open — so a mount that forgets it is
 * a type error, not an open gate.
 */
export type CellActionDeps = ActionFactoryDeps & {
	validate_data?: CellDataValidator;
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
 * them. `created_by` stays, as the byline. The level is required, so no verb
 * answers a cell without one. Twin of the Rust `cell_to_value`.
 *
 * @param row - the cell
 * @param access - the caller's level on it
 * @returns the wire cell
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
 * A relation list's far-end cells, `with_cells`: each id's cell once, in the
 * order `ids` first names it, as `viewer` may see it — a live cell it may view,
 * with its level's two nulls (`to_cell_json`). The list already kept only the
 * edges whose far end `viewer` may view; one deleted or hidden since that read
 * is left out. Twin of the Rust `far_end_cells`.
 *
 * @param deps - query deps
 * @param viewer - the caller, as the list bound it
 * @param ids - the page's far ends, in item order, repeats allowed
 * @returns the cells, in the order `ids` first names them
 */
export const query_far_end_cells_json = async (
	deps: QueryDeps,
	viewer: CellViewer,
	ids: ReadonlyArray<Uuid>
): Promise<Array<CellJson>> => {
	const distinct = [...new Set(ids)];
	if (distinct.length === 0) return [];
	const rows = await query_cell_list(deps, { ids: distinct, viewer, limit: distinct.length });
	const by_id = new Map(rows.map((r) => [r.id, r]));
	const cells: Array<CellJson> = [];
	for (const id of distinct) {
		const row = by_id.get(id);
		if (row) cells.push(to_cell_json(row, row.access));
	}
	return cells;
};

/**
 * The `{cell_id, kind?, path?}` envelope of the `cell_create` /
 * `cell_update` / `cell_delete` audit rows, `kind` and `path` omitted when
 * null. Relation-graph mutations are tracked independently via per-row
 * `cell_item_*` / `cell_field_*` events.
 */
const cell_mutation_metadata = (row: CellRow): CellAuditMetadata => ({
	cell_id: row.id,
	...(row.kind !== null ? { kind: row.kind } : {}),
	...(row.path !== null ? { path: row.path } : {})
});

/**
 * Options for `create_cell_actions`.
 *
 * `roles` is the mounting's role registry — the one its auth surface is built
 * over. `cell_delete` reads its scope kinds (`cell_kind_is_scope`): deleting a
 * cell of a kind a registered scope kind's scopes are
 * (`create_cell_scope_kind`) tears that scope down. Twin of the Rust
 * `CellSpecSetOptions.roles`.
 */
export interface CellActionsOptions {
	readonly roles: RoleRegistry;
}

/**
 * Create the generic cell RPC actions.
 *
 * @param deps - `CellActionDeps`
 * @param options - the role registry: `cell_delete`'s scope kinds
 * @returns the cell CRUD and clone actions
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
		// Per-kind shape validation (sub-API). Unknown kinds pass through;
		// known kinds with malformed payloads surface as invalid_params.
		const kind = input.kind ?? null;
		validate_data_or_throw(kind, input.data);
		const parent_id = input.parent_id ?? null;
		// Directory tree: resolve the governing `root_id` from the parent. Runs
		// whether or not an authorizer is mounted — `root_id` is written
		// regardless, and an unviewable parent 404-masks the attempt (the same
		// IDOR mask the read path uses; never reveals a hidden container). A root
		// creation (`parent_id` null/absent) has `root_id = null`. When the parent
		// is not the root, the root is read **in-tx** for its liveness: a missing
		// or soft-deleted root answers `cell_not_found` like a missing parent
		// (soft delete doesn't cascade, so a live parent can sit under a
		// tombstoned root), so nothing is written pointing at the tombstone, and
		// an authorizer never sees a root id it can't read.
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
		// Parent-aware create authorizer (opt-in). Runs after shape validation
		// and after the parent-resolve (a hidden parent already 404-masked).
		// `{allow: false}` for a *viewable* parent / a root creation is a 403
		// `forbidden` (not the 404 mask).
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
		await require_new_refs_held(ctx, auth, null, input.data as unknown as Json);
		let row: CellRow;
		try {
			row = await query_cell_create(ctx, {
				// Boundary cast: `CellData` is structurally JSON-compatible at
				// runtime (loose object of JSON-safe values), but its inferred
				// type carries `T | undefined` from `optional` which doesn't
				// extend `Json`. The DB column is JSONB; the cast trusts the
				// schema-validated runtime shape.
				data: input.data as unknown as Json,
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
		// One read: the cell and the caller's level on it. A miss and a cell
		// the caller can't view answer the same 404, so a private cell's
		// existence doesn't leak.
		const read = id === null ? null : await query_cell_for_viewer(ctx, auth, id);
		if (!read || read.access === 'none') throw cell_not_found_error();
		const row = read.cell;
		// The two bundle fetches share only `row.id`. Each fetches one over the
		// cap so we can detect truncation without a separate count query.
		const [fields, items] = await Promise.all([
			query_cell_field_list_for_source(ctx, CELL_VIEWER_UNRESTRICTED, row.id, {
				limit: CELL_RELATIONS_BUNDLE_LIMIT + 1
			}),
			query_cell_item_list_for_parent(ctx, CELL_VIEWER_UNRESTRICTED, row.id, {
				limit: CELL_RELATIONS_BUNDLE_LIMIT + 1
			})
		]);
		const can_edit = cell_access_edits(read.access);
		// `can_grant` gates the share UI — managing grants is a manage-tier
		// affordance (admin / owner), so it tracks `'manage'` rather than the
		// broader `can_edit` (editor-grant holders edit, but the share list is
		// the manager's to curate).
		const can_grant = read.access === 'manage';
		const fields_truncated = fields.length > CELL_RELATIONS_BUNDLE_LIMIT;
		const fields_bundled = fields_truncated ? fields.slice(0, CELL_RELATIONS_BUNDLE_LIMIT) : fields;
		const items_truncated = items.length > CELL_RELATIONS_BUNDLE_LIMIT;
		const items_bundled = items_truncated ? items.slice(0, CELL_RELATIONS_BUNDLE_LIMIT) : items;
		// Strict target-visibility: drop bundled relations whose target
		// the caller can't view, so a viewer of this cell can't enumerate
		// private linked cells by id. One batched filter over both relation
		// id-sets. `*_truncated` still reflects the raw relation size.
		const visible_targets = await query_cell_visible_ids(ctx, auth, [
			...fields_bundled.map((f) => f.target_id),
			...items_bundled.map((i) => i.child_id)
		]);
		const fields_visible = fields_bundled.filter((f) => visible_targets.has(f.target_id));
		const items_visible = items_bundled.filter((i) => visible_targets.has(i.child_id));
		return {
			cell: to_cell_json(row, read.access),
			fields: fields_visible.map(to_field_json),
			fields_truncated,
			items: items_visible.map(to_item_json),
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
		const path_provided = Object.hasOwn(input, 'path');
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
		// Per-kind shape validation when `data` is supplied, against the
		// cell's `kind`. Patch-only — we don't validate the existing
		// row's data on update (validation is for incoming patches). `data`
		// writes fully replace, so the patch IS the post-update state. A stray
		// `kind` inside it is rejected (kind is the write-once top-level column —
		// `cell_update` cannot change it, structurally: it is not even a field on
		// `CellUpdateInput`).
		if (input.data !== undefined) {
			reject_kind_in_data(input.data);
			validate_data_or_throw(cell.kind, input.data);
			// Possession-gated ref admission against the locked row's refs: refs
			// the cell carries stay, whoever introduced them, and a write that
			// landed before the lock is the base. A write with no `data` writes no
			// refs and reads no holders.
			await require_new_refs_held(ctx, auth, cell.refs, input.data as unknown as Json);
		}
		let updated: CellRow | null;
		try {
			updated = await query_cell_update(ctx, input.cell_id, {
				// Boundary cast (see `create_handler`).
				data: input.data as unknown as Json | undefined,
				visibility: input.visibility,
				path: path_provided ? (input.path ?? null) : undefined,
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
		// Fetch first so we can audit `kind` + `path` after the soft-delete
		// flips `deleted_at`.
		const { cell: existing } = await require_manageable_cell(ctx, auth, input.cell_id);
		// The cell may be a scope (`create_cell_scope_kind`): take its scope
		// lock exclusive before the row, so a grant, an assign or an accept at
		// it either commits first or waits and reads it deleted. After the gate,
		// so a refused caller holds no lock; the read above locks no row.
		await query_scope_lock_exclusive(ctx, input.cell_id);
		// Then the cell's row, before the teardown's grant rows: a content write
		// holds the row and then share-locks its role grants before its commit,
		// so a teardown that took those grants first would wait on the row and
		// deadlock with it.
		if (!(await query_cell_lock_for_write(ctx, input.cell_id))) {
			// Raced with another deleter.
			throw cell_not_found_error();
		}
		// A cell of a registered scope kind's cell kind is a scope: its delete is
		// the scope's teardown, every active grant at it revoked and every
		// pending offer superseded, in this transaction (the lock above is
		// re-entrant). A miss below throws, rolling it back.
		const teardown: RevokeForScopeResult | null =
			existing.kind !== null && cell_kind_is_scope(roles, existing.kind)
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
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_delete', cell_mutation_metadata(existing));
		return { ok: true, deleted: true };
	};

	/**
	 * Insert one cloned cell row owned by the caller.
	 *
	 * `data` is `{...source.data, ...patch}` — patch wins last for
	 * predictable merge semantics. `path` is always nulled (admin-only
	 * paths can't auto-clone — no admin escalation through clone).
	 * Relations (`cell_field`, `cell_item`) are NOT copied here; the
	 * caller copies fields shallowly and walks items per the clone
	 * semantics in `clone_handler`. Provenance lives only in the
	 * `cell_clone` audit row's `source_id`; `data` carries no
	 * server-stamped provenance fields.
	 *
	 * Each cloned row is a creation — a fresh, unparented cell of the
	 * source's kind — so a mounted `authorize_create` gates it exactly as it
	 * gates a parentless `cell_create`: `{allow: false}` is the same 403
	 * `cell_create_forbidden`. So clone is no side door past the
	 * creation policy: a caller denied a root `cell_create` of some kind can't
	 * clone a viewable cell of that kind into one they own.
	 *
	 * Each row then passes ref admission against **its own source row's** refs
	 * (`require_new_refs_held`): what the source already carries is cloned
	 * without holding it, and only a ref the root's `patch` adds needs
	 * possession.
	 */
	const clone_one_cell_row = async (
		ctx: ActionContext | ActionActorContext,
		source: CellRow,
		auth: RequestActorContext,
		options: { patch_data?: CellData }
	): Promise<CellRow> => {
		const merged_data = merge_clone_data(source, options.patch_data);
		// Per-kind shape validation runs on the merged result (sub-API), under
		// the source's kind (the clone inherits it). Source rows are validated
		// on their original create; the patch could violate the kind shape
		// (e.g., remove a required field).
		validate_data_or_throw(source.kind, merged_data);
		// Creation-capability gate, after the shape check (the `cell_create`
		// order). The clone is parentless, so no `parent_kind` / `root_id`.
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
		// Possession-gated ref admission against the source row's refs: a clone
		// carries what the source already serves to this viewer; a patch adding a
		// ref needs the caller to hold it.
		await require_new_refs_held(ctx, auth, source.refs, merged_data as unknown as Json);
		return query_cell_create(ctx, {
			// Boundary cast (see `create_handler`).
			data: merged_data as unknown as Json,
			// Clone inherits the source's kind verbatim — kind is fixed at
			// birth and a `with_data_patch` can't reach the column.
			kind: source.kind,
			visibility: source.visibility,
			path: null, // admin-only paths cannot auto-clone
			created_by: auth.actor.id
		});
	};

	/**
	 * The data a clone of `source` stores. Both sides are `CellData` (loose
	 * objects), so a patch-last shallow merge composes cleanly.
	 */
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
		// 404 covers both miss and unauthorized read — same shape as cell_get
		// so the existence of private cells doesn't leak through clones.
		const { cell: source } = await require_viewable_cell(ctx, auth, input.source_id);

		// A patch is wire-supplied `data` — reject a stray `kind` (kind is the
		// immutable top-level column; the clone inherits `source.kind`).
		if (input.with_data_patch !== undefined) reject_kind_in_data(input.with_data_patch);

		const deep = input.deep === true;
		// Strict target-visibility: only edges whose target the caller may view
		// are read. `cell_field_set` and `cell_item_insert` gate the target on
		// view, so copying the rest would make clone a side door to
		// owning edges into private cells. The bound is on those alone, one read
		// past it: counting the raw edges would leak that some are hidden.
		const viewer = cell_viewer_from_auth(auth);
		const edges_limit = { limit: CELL_RELATIONS_BUNDLE_LIMIT + 1 };
		const source_fields = await query_cell_field_list_for_source(
			ctx,
			viewer,
			source.id,
			edges_limit
		);
		const source_items = await query_cell_item_list_for_parent(ctx, viewer, source.id, edges_limit);
		if (
			source_fields.length > CELL_RELATIONS_BUNDLE_LIMIT ||
			source_items.length > CELL_RELATIONS_BUNDLE_LIMIT
		) {
			throw cell_clone_too_large_error();
		}
		const root_bytes = await query_cell_data_bytes(
			ctx,
			merge_clone_data(source, input.with_data_patch) as unknown as Json
		);
		if (root_bytes > CELL_CLONE_DATA_BYTES_MAX) throw cell_clone_too_large_error();
		// Deep mode: bulk-load the children once (not a per-child get in the
		// loop). Every item weighs, not every distinct child, since a child held
		// at two positions is copied twice. Shallow mode copies edges and needs
		// no row loads.
		const children = new Map<string, CellRow>();
		if (deep) {
			const child_rows = await query_cell_load_many_within(
				ctx,
				viewer,
				source_items.map((i) => i.child_id),
				CELL_CLONE_DATA_BYTES_MAX - root_bytes
			);
			if (child_rows === null) throw cell_clone_too_large_error();
			for (const child of child_rows) children.set(child.id, child);
		}

		// `cell_clone_action_spec.side_effects = true`, so the RPC
		// dispatcher already wraps the handler in a transaction —
		// `ctx.db` is transaction-scoped. Every write below participates
		// in that single transaction and rolls back together on any
		// failure. No nested `ctx.db.transaction(...)` here.
		const cloned_root = await clone_one_cell_row(ctx, source, auth, {
			patch_data: input.with_data_patch
		});

		// Copy outgoing fields shallowly: the clone points at the same
		// targets the source did (fields are JSON references, not
		// contents). Cloning `foo` should not deep-clone `foo.author`.
		for (const f of source_fields) {
			// Route through the query layer (not raw SQL) for parity with the
			// item-copy path below. The clone target is fresh, so the UPSERT's
			// `ON CONFLICT` is a no-op — behaviorally a plain insert.
			await query_cell_field_set(ctx, {
				source_id: cloned_root.id,
				name: f.name,
				target_id: f.target_id
			});
		}

		// Items: deep clones each child and re-attaches at the source position
		// (the clone's `(parent_id, position)` slot is fresh, so nothing
		// collides); shallow copies the edge, sharing both `child_id` and
		// `position`.
		let cloned_child_count = 0;
		for (const item of source_items) {
			let child_id = item.child_id;
			if (deep) {
				// absent: deleted or turned private between the item read and the
				// bulk load. Dropped silently, as a hidden child is.
				const child = children.get(item.child_id);
				if (child === undefined) continue;
				child_id = (await clone_one_cell_row(ctx, child, auth, {})).id;
				cloned_child_count++;
			}
			await query_cell_item_insert(ctx, {
				parent_id: cloned_root.id,
				position: item.position,
				child_id
			});
		}

		// `kind` is the source's (not the cloned row's) so the audit trail
		// attributes the clone to the source's shape.
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_clone', {
			source_id: source.id,
			new_id: cloned_root.id,
			deep,
			item_count: cloned_child_count,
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
		// An `ids` batch is never paged: a page field beside it would cut the
		// batch short with nothing saying so. A `null` cursor is the first page.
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
		// account with several actors naming none) — is the anonymous viewer.
		// `created_by` from one is a soft account-id enumeration probe ("does
		// account X have any public cells?"), and `shared_with: 'me'` resolves to
		// the acting actor's grants, so both need an actor.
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
		// The caller the SQL view predicate binds — the acting actor, the
		// global admin flag, and the actor's active role grants for the
		// `cell_grant` role-shaped EXISTS (a NULL `scope_id` is a global
		// grant); an account-grain caller binds as anonymous.
		const viewer = cell_viewer_from_auth(auth);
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
			viewer,
			shared_with_caller_only: input.shared_with === 'me',
			order_by,
			order_direction,
			after,
			// one past the page, to learn whether a next one exists
			limit: limit + 1
		});
		const page = to_list_page(rows, limit, (r) => r, order_tag);
		let cell_grants: Record<string, Array<GrantJson>> | undefined;
		if (input.shared_with === 'me' && page.items.length > 0 && viewer.kind === 'actor') {
			const grant_rows = await query_cell_grants_for_caller_in_cells(
				ctx,
				page.items.map((r) => r.id),
				viewer
			);
			cell_grants = {};
			for (const g of grant_rows) {
				(cell_grants[g.cell_id] ??= []).push(to_grant_json(g));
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
