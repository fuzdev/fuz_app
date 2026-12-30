/**
 * The cell verbs' shared gates and audit emit.
 *
 * A gate answers a miss and a denial with the same `cell_not_found` 404. A 403 on
 * denial would confirm the row exists, so a caller with no authority could walk
 * ids and read a private cell's existence off the difference; one wire shape for
 * both is the IDOR mask.
 *
 * `require_viewable_cell` and `require_manageable_cell` decide on one unlocked
 * read. A write to an existing cell's content gates and locks
 * (`lock_editable_cell`), then checks a link's far end under that lock
 * (`require_link_end_viewable`). A grant change decides on an unlocked read, then
 * locks and reads the level again (`lock_cell_for_grant_change`). A create or a clone
 * sent with a `nonce` first looks for the cell an earlier one made
 * (`cell_nonce_is_used`).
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
	query_cell_access_for_caller,
	query_cell_bump_revision,
	query_cell_for_caller,
	query_cell_get,
	query_cell_lock_for_grant,
	query_cell_lock_for_write,
	type CellRow
} from '../db/cell_queries.ts';
import { cell_access_edits, type CellAccess } from '../db/cell_access_sql.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { AuditLogInput } from './audit_log_schema.ts';
import type { AuditEmitter } from './audit_emitter.ts';
import {
	ERROR_CELL_KIND_IN_DATA,
	ERROR_CELL_NOT_FOUND,
	ERROR_CELL_REVISION_CONFLICT
} from './cell_action_specs.ts';
import type { CellData } from './cell_data_schema.ts';
import type { CellRevision } from './cell_json_schema.ts';
import type { RequestActorContext, RequestContext } from './request_context.ts';

/** The 404 every cell gate answers for a miss and a denial alike. */
export const cell_not_found_error = (): ReturnType<typeof jsonrpc_errors.not_found> =>
	jsonrpc_errors.not_found('cell', { reason: ERROR_CELL_NOT_FOUND });

/**
 * The consumer's per-kind `data` validator (`CellActionDeps.validate_data`):
 * accepts or throws, never rewrites.
 */
export type CellDataValidator = (kind: string | null, data: Readonly<CellData>) => void;

/**
 * Reject a `kind` key supplied inside `data` (`ERROR_CELL_KIND_IN_DATA` says why).
 *
 * @throws ThrownJsonrpcError `invalid_params` with reason `cell_kind_in_data` when `data` carries `kind`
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
 * `invalid_params`: the dispatcher converts only its own input parse's failures,
 * and would answer this one as an internal error. In DEV the error carries the
 * `issues`.
 *
 * @throws ThrownJsonrpcError `invalid_params` when the validator throws a schema error; any other throw passes through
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

/** Load a cell with the caller's level on it, 404-masking a miss and a level `admits` refuses. */
const require_cell_access = async (
	deps: QueryDeps,
	auth: RequestContext | null,
	cell_id: Uuid,
	admits: (access: CellAccess) => boolean
): Promise<{ cell: CellRow; access: CellAccess }> => {
	const read = await query_cell_for_caller(deps, auth, cell_id);
	if (!read || !admits(read.access)) throw cell_not_found_error();
	return { cell: read.cell, access: read.access };
};

/**
 * Load a cell and gate the caller on view (`CellAccess` above `'none'`), in one
 * query. For reads, and for a create's parent. The far end a write links to is
 * checked under the write's lock instead (`require_link_end_viewable`).
 *
 * @param auth - the caller, or `null` when unauthenticated
 * @returns the loaded row and the caller's level on it
 * @throws ThrownJsonrpcError the `cell_not_found` 404 on a miss or a denial
 */
export const require_viewable_cell = (
	deps: QueryDeps,
	auth: RequestContext | null,
	cell_id: Uuid
): Promise<{ cell: CellRow; access: CellAccess }> =>
	require_cell_access(deps, auth, cell_id, (access) => access !== 'none');

/**
 * Load a cell and gate the caller on manage (`CellAccess` `'manage'`), in one
 * query. Manage is admin-or-owner and not a grant level. A viewer or an editor
 * gets the same 404 a stranger does, though either may read the cell.
 *
 * @returns the loaded row and the caller's level on it
 * @throws ThrownJsonrpcError the `cell_not_found` 404 on a miss or a denial
 */
export const require_manageable_cell = (
	deps: QueryDeps,
	auth: RequestActorContext,
	cell_id: Uuid
): Promise<{ cell: CellRow; access: CellAccess }> =>
	require_cell_access(deps, auth, cell_id, (access) => access === 'manage');

/**
 * Whether a `cell_create` or `cell_clone` is a repeat: some cell has the id its `nonce`
 * derives, a deleted one included.
 *
 * Ask before every other check of the handler. The checks decide whether a cell may be
 * made. Asked again on a resend they could refuse one that was made (its parent hidden
 * since, a role lost), and the client would believe that it wasn't.
 *
 * A `false` can be out of date by the time the row is written, so the insert is
 * `query_cell_create_with_id`, and its `null` is a repeat too.
 *
 * @param id - from `derive_cell_create_id` or `derive_cell_clone_id`
 */
export const cell_nonce_is_used = async (deps: QueryDeps, id: Uuid): Promise<boolean> =>
	(await query_cell_get(deps, id, { include_deleted: true })) !== null;

/**
 * Gate the caller on edit of a write's target cell, then lock it and gate
 * again. A content write runs this before it reads anything of the cell, and
 * decides on the row and the level it returns, never an earlier read.
 *
 * - The caller's level on an unlocked read, so a refused caller takes no lock.
 * - The row under `FOR NO KEY UPDATE` (`query_cell_lock_for_write`), so two
 *   writes to one cell take turns between their decisions and their writes.
 * - The level again, so a grant revoked or a cell deleted while the write waited
 *   refuses it. It is a second statement after the lock, never a column of the
 *   locking `SELECT` (`query_cell_for_caller` says why).
 * - The row's `revision` against `expected_revision`, when the caller gave one. After
 *   the level, so a caller who can't edit the cell gets the 404, never a 409.
 *
 * A grant change locks the row too (`lock_cell_for_grant_change`), so one that
 * starts after the second read waits for the write's commit.
 *
 * @param ctx - the request context (`ctx.db` is the request transaction)
 * @param expected_revision - the input's `expected_revision`, `undefined` to write whatever the revision is
 * @returns the row and the level, both read under the lock
 * @throws ThrownJsonrpcError the `cell_not_found` 404 when no live cell has the id or the caller doesn't edit it, before or under the lock; the `cell_revision_conflict` 409, with the row's revision as `current_revision`, when it isn't `expected_revision`
 * @mutates `cell` - row-locks the target until the transaction ends
 */
export const lock_editable_cell = async (
	ctx: ActionContext,
	auth: RequestActorContext,
	cell_id: Uuid,
	expected_revision: CellRevision | undefined
): Promise<{ cell: CellRow; access: CellAccess }> => {
	const gate = await query_cell_access_for_caller(ctx, auth, cell_id);
	if (gate === null || !cell_access_edits(gate)) throw cell_not_found_error();
	const cell = await query_cell_lock_for_write(ctx, cell_id);
	if (!cell) throw cell_not_found_error();
	const access = await query_cell_access_for_caller(ctx, auth, cell.id);
	if (access === null || !cell_access_edits(access)) throw cell_not_found_error();
	const revision_moved = expected_revision !== undefined && cell.revision !== expected_revision;
	if (revision_moved) {
		throw jsonrpc_errors.conflict('cell has changed since expected_revision', {
			reason: ERROR_CELL_REVISION_CONFLICT,
			current_revision: cell.revision
		});
	}
	return { cell, access };
};

/**
 * Gate the caller on view of the far end a write links to (`cell_field_set`'s
 * target, `cell_item_insert`'s child), after the write locked its own cell
 * (`lock_editable_cell`). Without it a link would be an existence oracle: a
 * caller could point a field at any id and read the answer off whether the
 * write succeeded.
 *
 * Read after the lock, so a grant revoked, a cell made private, or a cell deleted
 * while the write waited refuses the link. The far end itself isn't locked: a
 * change to it that commits between this read and the write's commit doesn't
 * refuse the link.
 *
 * @param ctx - the request context (`ctx.db` is the request transaction)
 * @param cell_id - the far end of the link
 * @throws ThrownJsonrpcError the `cell_not_found` 404 when no live cell has the id or the caller can't view it
 */
export const require_link_end_viewable = async (
	ctx: ActionContext,
	auth: RequestActorContext,
	cell_id: Uuid
): Promise<void> => {
	// Closing the gap after this read would take the far end's row `FOR SHARE`
	// here, grant changes taking `FOR NO KEY UPDATE` rather than `FOR SHARE` so
	// they conflict with it, and the two cells locked in id order, which would
	// serialize every edit that links a popular target.
	const access = await query_cell_access_for_caller(ctx, auth, cell_id);
	if (access === null || access === 'none') throw cell_not_found_error();
};

/**
 * Lock a grant change's cell and read the caller's level on it. It doesn't judge
 * the level: the caller checks `access`.
 *
 * The row is share-locked (`query_cell_lock_for_grant`), which conflicts with a
 * content write's lock (`lock_editable_cell`): a write that read its level before
 * the change commits before the change does, and one that locks after reads the
 * changed level, so a revoke or a downgrade that answered is never followed
 * by a write it should have refused.
 *
 * Call it after the verb decided on an unlocked read, so a refused caller
 * takes no lock: a share locker doesn't queue behind a waiting write, so
 * refused callers holding the row could starve the cell's writes.
 *
 * Lock order: the grantee's account row first (`cell_grant_create`), then
 * this, then the grant row.
 *
 * @param ctx - the request context (`ctx.db` is the request transaction)
 * @returns the row's `id` and `created_by` and the caller's level, read under the lock, or `null` when no live cell has the id
 * @mutates `cell` - share-locks the cell's row until the transaction ends
 */
export const lock_cell_for_grant_change = async (
	ctx: ActionContext,
	auth: RequestActorContext,
	cell_id: Uuid
): Promise<{ id: Uuid; created_by: Uuid | null; access: CellAccess } | null> => {
	const cell = await query_cell_lock_for_grant(ctx, cell_id);
	if (!cell) return null;
	const access = await query_cell_access_for_caller(ctx, auth, cell.id);
	if (access === null) return null;
	return { id: cell.id, created_by: cell.created_by, access };
};

/**
 * Move a cell's `revision`, with `updated_at` and `updated_by`, after a content
 * write through another table (a field or item write), under the row lock
 * `lock_editable_cell` took.
 *
 * @param auth - the caller, whose acting actor is the writer
 * @returns the revision the write left the cell at
 * @throws ThrownJsonrpcError the `cell_not_found` 404 when no live row matched (unreachable under the lock)
 * @mutates `cell` - moves `revision`, `updated_at` and `updated_by` on one row
 */
export const bump_cell_revision = async (
	ctx: ActionContext,
	auth: RequestActorContext,
	cell_id: Uuid
): Promise<CellRevision> => {
	const row = await query_cell_bump_revision(ctx, cell_id, auth.actor.id);
	if (!row) throw cell_not_found_error();
	return row.revision;
};

/**
 * Emit a cell-domain audit event for the caller, with `actor_id`,
 * `account_id`, and `ip` lifted from `auth` and `ctx`. `metadata` is the
 * event's own envelope.
 *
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
