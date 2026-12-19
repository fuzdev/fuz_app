/**
 * The cell verbs' shared gates and audit emit.
 *
 * Every gate reads the cell with the caller's level on it in one query
 * (`query_cell_for_viewer`), and answers a miss and a denial with the same
 * `cell_not_found` 404. A 403 on denial would confirm the row exists, so a
 * caller with no authority could walk ids and read a private cell's existence
 * off the difference; one wire shape for both is the IDOR mask. Each gate
 * returns the loaded row and the level, so a handler that needs either
 * doesn't re-read it.
 *
 * Twins of the Rust `fuz_cell_actions` helpers; `require_viewable_cell`
 * covers both of Rust's authenticated and `_optional_auth` read gates.
 *
 * @module
 */

import type { ActionActorContext, ActionContext } from '../actions/action_types.ts';
import { dev_only, jsonrpc_errors } from '../http/jsonrpc_errors.ts';
import { is_schema_validation_error, to_wire_issues } from '../schema_issues.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import {
	query_cell_access_for_viewer,
	query_cell_bump_revision,
	query_cell_for_viewer,
	query_cell_lock_for_grant,
	query_cell_lock_for_write,
	type CellRow
} from '../db/cell_queries.ts';
import { cell_access_edits, type CellAccess } from '../db/cell_access_sql.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { AuditLogInput } from './audit_log_schema.ts';
import type { AuditEmitter } from './audit_emitter.ts';
import { ERROR_CELL_KIND_IN_DATA, ERROR_CELL_NOT_FOUND } from './cell_action_specs.ts';
import type { CellData } from './cell_data_schema.ts';
import type { RequestActorContext, RequestContext } from './request_context.ts';

/**
 * The 404 every cell gate answers for a miss and a denial alike.
 *
 * @returns the `cell_not_found` JSON-RPC error
 */
export const cell_not_found_error = (): ReturnType<typeof jsonrpc_errors.not_found> =>
	jsonrpc_errors.not_found('cell', { reason: ERROR_CELL_NOT_FOUND });

/**
 * The consumer's per-kind `data` validator (`CellActionDeps.validate_data`):
 * accepts or throws, never rewrites.
 */
export type CellDataValidator = (kind: string | null, data: Readonly<CellData>) => void;

/**
 * Reject a `kind` key supplied inside `data`. `kind` is the top-level
 * `cell.kind` column (write-once capability axis), so a copy inside the
 * loose `data` blob would be a second source of truth that silently
 * diverges on update. Fail-loud `invalid_params` at every wire-`data`
 * boundary (create / update / clone-patch).
 *
 * @param data - the wire `data`
 * @throws the `cell_kind_in_data` `invalid_params` when `data` carries `kind`
 */
export const reject_kind_in_data = (data: CellData): void => {
	if (Object.hasOwn(data, 'kind')) {
		throw jsonrpc_errors.invalid_params(
			'cell.data must not contain `kind` (it is a top-level field)',
			{ reason: ERROR_CELL_KIND_IN_DATA }
		);
	}
};

/**
 * Run the optional per-kind `validate_data` callback, turning a thrown
 * `SchemaError` (`is_schema_validation_error`) into the standard
 * `invalid_params`, so per-kind validation failures reach clients as -32602
 * (not -32603 / internal). The dispatcher only converts validation failures
 * of wire-level input schemas; sub-API validation runs inside the handler.
 *
 * @param validate_data - the mounted validator, if any
 * @param kind - the cell's kind
 * @param data - the `data` to write
 * @throws `invalid_params` when the validator refuses with a schema error, else what it throws
 */
export const validate_cell_data = (
	validate_data: CellDataValidator | undefined,
	kind: string | null,
	data: CellData
): void => {
	if (validate_data === undefined) return;
	try {
		validate_data(kind, data);
	} catch (err) {
		if (is_schema_validation_error(err)) {
			throw jsonrpc_errors.invalid_params(
				'cell.data shape validation failed',
				dev_only(() => ({ issues: to_wire_issues(err.issues) }))
			);
		}
		throw err;
	}
};

/** A gate's answer: the loaded row and the caller's level on it. */
const require_cell_access = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	cell_id: Uuid,
	admits: (access: CellAccess) => boolean
): Promise<{ cell: CellRow; access: CellAccess }> => {
	const read = await query_cell_for_viewer(deps, auth, cell_id);
	if (!read || !admits(read.access)) throw cell_not_found_error();
	return { cell: read.cell, access: read.access };
};

/**
 * Load a cell and gate the caller on view (`CellAccess` above `'none'`),
 * 404-masking a miss and a denial alike, in one query
 * (`query_cell_for_viewer`).
 *
 * The read tier: a create's parent, a clone's source, the far endpoint a write
 * links to (so a link is no existence oracle), and the endpoints of the
 * public relation lists, where `auth` may be `null`.
 *
 * @param deps - query deps
 * @param auth - the caller, or `null` when unauthenticated
 * @param cell_id - the cell to load
 * @returns the loaded row and the caller's level on it
 * @throws the `cell_not_found` 404 on a miss or a denial
 */
export const require_viewable_cell = (
	deps: QueryDeps,
	auth: RequestContext | null,
	cell_id: Uuid
): Promise<{ cell: CellRow; access: CellAccess }> =>
	require_cell_access(deps, auth, cell_id, (access) => access !== 'none');

/**
 * Load a cell and gate the caller on edit (`CellAccess` `'edit'` or
 * `'manage'`), 404-masking a miss and a denial alike, in one query
 * (`query_cell_for_viewer`).
 *
 * The write tier: `cell_update`, the source a field write writes, and the
 * parent every item mutation writes. `cell_delete` is the manage tier
 * (`require_manageable_cell`).
 *
 * @param deps - query deps
 * @param auth - the caller
 * @param cell_id - the cell to load
 * @returns the loaded row and the caller's level on it
 * @throws the `cell_not_found` 404 on a miss or a denial
 */
export const require_editable_cell = (
	deps: QueryDeps,
	auth: RequestActorContext,
	cell_id: Uuid
): Promise<{ cell: CellRow; access: CellAccess }> =>
	require_cell_access(deps, auth, cell_id, cell_access_edits);

/**
 * Load a cell and gate the caller on manage (`CellAccess` `'manage'`),
 * 404-masking a miss and a denial alike, in one query
 * (`query_cell_for_viewer`).
 *
 * The manage tier: `cell_delete`, `cell_audit_list`, `cell_grant_create`,
 * `cell_grant_list`. Manage is admin-or-owner and not a
 * grant level. A viewer or an editor gets the same mask a stranger does,
 * though either may read the cell: the 404 keeps one refusal shape across the
 * tier, so a manage verb's answer never differs by what grant the caller holds.
 *
 * @param deps - query deps
 * @param auth - the caller
 * @param cell_id - the cell to load
 * @returns the loaded row and the caller's level on it
 * @throws the `cell_not_found` 404 on a miss or a denial
 */
export const require_manageable_cell = (
	deps: QueryDeps,
	auth: RequestActorContext,
	cell_id: Uuid
): Promise<{ cell: CellRow; access: CellAccess }> =>
	require_cell_access(deps, auth, cell_id, (access) => access === 'manage');

/**
 * Lock a write's target cell and gate the caller on edit again. The row is
 * read under `FOR NO KEY UPDATE` (`query_cell_lock_for_write`), so two
 * writes to one cell take turns between their decisions and their writes.
 * The handler's edit gate ran before the lock, so it runs again here: the
 * level is a second statement after the lock (`query_cell_access_for_viewer`,
 * the level alone, since the lock already returned the row), never
 * a column of the locking `SELECT`, whose grant subqueries would keep the
 * snapshot from before a wait, so a grant revoked during the wait would still
 * admit. A grant change that landed between the gate and the lock refuses as
 * the gate does, the 404 mask — and a delete that raced it is the same 404.
 * A grant change locks the row too (`lock_cell_for_grant_change`), so one
 * that starts after the level read waits for the write's commit.
 *
 * @param ctx - the request context (`ctx.db` is the request transaction)
 * @param auth - the caller
 * @param cell_id - the target cell
 * @returns the locked row and the level read under the lock, which every later decision of the write reads
 * @throws the `cell_not_found` 404 when the cell was deleted under the write, or the caller no longer edits it
 * @mutates `cell` - row-locks the target until the transaction ends
 */
export const lock_editable_cell = async (
	ctx: ActionContext,
	auth: RequestActorContext,
	cell_id: Uuid
): Promise<{ cell: CellRow; access: CellAccess }> => {
	const cell = await query_cell_lock_for_write(ctx, cell_id);
	if (!cell) throw cell_not_found_error();
	const access = await query_cell_access_for_viewer(ctx, auth, cell.id);
	if (access === null || !cell_access_edits(access)) throw cell_not_found_error();
	return { cell, access };
};

/**
 * Lock a grant change's cell and read the caller's level on it. The row is
 * share-locked (`query_cell_lock_for_grant`), which conflicts with a content
 * write's lock (`lock_editable_cell`): a write that read its level before the
 * change commits before the change does, and one that locks after reads the
 * changed level, so a revoke or a downgrade that answered is never followed
 * by a write it should have refused. The level is a second statement after
 * the lock (`query_cell_access_for_viewer`), for the reason there.
 *
 * Call it after the verb decided on an unlocked read, so a refused caller
 * takes no lock: a share locker doesn't queue behind a waiting write, so
 * refused callers holding the row could starve the cell's writes.
 *
 * Lock order: the grantee's account row first (`cell_grant_create`), then
 * this, then the grant row.
 *
 * @param ctx - the request context (`ctx.db` is the request transaction)
 * @param auth - the caller
 * @param cell_id - the cell whose grants change
 * @returns the locked row's `id` and `created_by` with the caller's level read under the lock, or `null` when no live cell has the id
 * @mutates `cell` - share-locks the cell's row until the transaction ends
 */
export const lock_cell_for_grant_change = async (
	ctx: ActionContext,
	auth: RequestActorContext,
	cell_id: Uuid
): Promise<{ id: Uuid; created_by: Uuid | null; access: CellAccess } | null> => {
	const cell = await query_cell_lock_for_grant(ctx, cell_id);
	if (!cell) return null;
	const access = await query_cell_access_for_viewer(ctx, auth, cell.id);
	if (access === null) return null;
	return { id: cell.id, created_by: cell.created_by, access };
};

/**
 * Move a cell's `revision` after a direct content write through another
 * table (a field or item write), under the row lock `lock_editable_cell`
 * took.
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

/**
 * Emit a cell-domain audit event for the caller, with `actor_id`,
 * `account_id`, and `ip` lifted from `auth` and `ctx`. `metadata` is the
 * event's own envelope.
 *
 * @param ctx - the action context
 * @param audit - the bound audit emitter
 * @param auth - the caller
 * @param event_type - the cell event
 * @param metadata - the event's metadata envelope
 * @mutates `audit_log` table - inserts the row through `audit.emit`, in the request transaction
 * @throws Error when the in-transaction INSERT fails, failing the handler
 */
export const emit_cell_audit = <T extends string>(
	ctx: ActionContext | ActionActorContext,
	audit: AuditEmitter,
	auth: RequestActorContext,
	event_type: T,
	metadata: AuditLogInput<T>['metadata']
): Promise<void> =>
	audit.emit(ctx, {
		event_type,
		actor_id: auth.actor.id,
		account_id: auth.account.id,
		ip: ctx.client_ip,
		metadata
	});
