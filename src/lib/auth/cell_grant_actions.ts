/**
 * The handlers of the cell-grant verbs, bound to the specs in
 * `auth/cell_grant_action_specs.ts`.
 *
 * Grants are the manager's (admin or owner). An editor-grant holder edits the cell but
 * can't list its grants or make one: that would let an editor widen access, or mint peer
 * editors, and escape the manager's authority.
 *
 * - `cell_grant_create` — manage. The principal has to be a registered role, or a live
 *   actor who isn't the owner. Granting the same principal again updates the grant's
 *   `level` in place. A mounted `authorize_grant_create` narrows it.
 * - `cell_grant_revoke` — manage, or the caller's own actor-shaped grant ("leave shared
 *   cell"), or the steward of a scoped role grant's scope when `authorize_grant_revoke`
 *   is mounted.
 * - `cell_grant_find` — manage.
 *
 * A miss and a caller without the authority answer the same 404: `cell_not_found` for
 * create and find, `cell_grant_not_found` for a revoke, a grant on a deleted cell
 * included.
 *
 * Both writes first decide on an unlocked read, so a caller without the authority takes
 * no lock. Then they share-lock the cell's row, before the grant row, and read the level
 * again (`lock_cell_for_grant_change`, which says what that closes).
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
import { parse_find_page_cursor_admitted, to_find_page } from '../db/find_page.ts';
import type { RoleRegistry } from './role_schema.ts';
import type { ActionFactoryDeps } from './deps.ts';
import type { RequestActorContext } from './request_context.ts';
import type { Uuid } from '../primitive_schemas.ts';

import {
	cell_grant_create_action_spec,
	cell_grant_revoke_action_spec,
	cell_grant_find_action_spec,
	CELL_GRANT_FIND_CURSOR_GRAMMAR,
	CELL_GRANT_FIND_LIMIT_DEFAULT,
	ERROR_CELL_GRANT_NOT_AUTHORIZED,
	ERROR_CELL_GRANT_NOT_FOUND,
	ERROR_CELL_GRANT_PRINCIPAL_IS_OWNER,
	ERROR_CELL_GRANT_UNKNOWN_ROLE,
	type CellGrantCreateInput,
	type CellGrantCreateOutput,
	type CellGrantRevokeInput,
	type CellGrantRevokeOutput,
	type CellGrantFindInput,
	type CellGrantFindOutput,
	type CellGrantLevel,
	type CellGrantJson
} from './cell_grant_action_specs.ts';
import {
	cell_not_found_error,
	emit_cell_audit,
	lock_cell_for_grant_change,
	require_manageable_cell
} from './cell_action_helpers.ts';
import { query_account_lock_live_parties } from './account_queries.ts';
import { query_cell_access_for_caller, query_cell_for_caller } from '../db/cell_queries.ts';
import {
	query_cell_grant_create,
	query_cell_grant_get,
	query_cell_grant_delete,
	query_cell_grant_find_for_cell,
	type CellGrantRow,
	type CellGrantPrincipalQueryInput
} from '../db/cell_grant_queries.ts';
import type {
	CellGrantCreateAuditMetadata,
	CellGrantRevokeAuditMetadata,
	CellGrantPrincipalAuditMetadata
} from './cell_grant_audit_metadata.ts';

/**
 * Input to a `CellGrantCreateAuthorize` callback — the twin of the Rust
 * `CellGrantCreateAuthorizeInput`.
 */
export interface CellGrantCreateAuthorizeInput {
	/** The cell the grant names. */
	cell_id: Uuid;
	/** The cell's owner (`null` = a system cell). */
	cell_created_by: Uuid | null;
	/** The level the grant confers — on an upsert, the new level. */
	level: CellGrantCreateInput['level'];
	/** Who the grant admits: an actor, or a role at an optional scope. */
	principal: CellGrantPrincipalQueryInput;
}

/**
 * Opt-in gate on `cell_grant_create`, for a new grant and a level change alike. `false`
 * refuses with 403 `ERROR_CELL_GRANT_NOT_AUTHORIZED`, writing neither the grant nor an
 * audit row. Twin of the Rust `CellGrantCreateAuthorize` trait.
 *
 * A consumer narrows sharing with it (say, role-shaped grants only at a scope the caller
 * holds a role at). It can't widen it: every caller it sees already manages the cell,
 * and the principal is a registered role or a live actor. It runs before the check that
 * the principal isn't the owner.
 *
 * It runs holding the cell's row `FOR SHARE`, so a content write on the cell
 * waits for it, and any lock it takes comes after that row.
 *
 * `ctx.db` is the request transaction, for a callback that needs the database (a
 * scope-existence check, say). **Read-only** — the callback decides, it never writes;
 * a write would commit or roll back with the grant, and nothing enforces this but the
 * callback.
 */
export type CellGrantCreateAuthorize = (
	auth: RequestActorContext,
	input: CellGrantCreateAuthorizeInput,
	ctx: ActionContext
) => boolean | Promise<boolean>;

/**
 * Input to a `CellGrantRevokeAuthorize` callback — the twin of the Rust
 * `CellGrantRevokeAuthorizeInput`. Only a role-shaped grant with a scope
 * reaches the callback, so `role` and `scope_id` are always present.
 */
export interface CellGrantRevokeAuthorizeInput {
	/** The grant being revoked. */
	grant_id: Uuid;
	/** The cell the grant names. */
	cell_id: Uuid;
	/** The cell's owner (`null` = a system cell). */
	cell_created_by: Uuid | null;
	/** The role the grant admits. */
	role: string;
	/** The scope the grant is bound to — the scope whose steward the callback decides on. */
	scope_id: Uuid;
	/** The level the grant confers. */
	level: CellGrantLevel;
}

/**
 * Opt-in widening of `cell_grant_revoke` to a scope's steward. Twin of the Rust
 * `CellGrantRevokeAuthorize` trait.
 *
 * The counterpart of self-revoke: an actor may leave a cell shared with them, and for a
 * role-shaped grant the grantee is the scope, so the scope's steward speaks for it (say,
 * a teacher removing a cell shared into their classroom). The consumer decides who
 * stewards a scope, and for which roles.
 *
 * It is asked only when the caller doesn't manage the cell, and only for a role-shaped
 * grant with a non-null `scope_id` on a live cell. `true` revokes as a manager would,
 * with `steward: true` in the audit metadata. `false` answers the 404
 * `ERROR_CELL_GRANT_NOT_FOUND` a missing grant gets, so the caller doesn't learn the
 * grant exists. A throw isn't masked, so refuse with `false`.
 *
 * The grant it decides on is the grant revoked: a level change landing between the
 * decision and the delete answers the 404 too, rather than revoking a grant the callback
 * never judged. `ctx.db` is the request transaction, **read-only** as for
 * `CellGrantCreateAuthorize`.
 */
export type CellGrantRevokeAuthorize = (
	auth: RequestActorContext,
	input: CellGrantRevokeAuthorizeInput,
	ctx: ActionContext
) => boolean | Promise<boolean>;

export type CellGrantActionDeps = ActionFactoryDeps & {
	/**
	 * Narrows the grants a manager may make (`CellGrantCreateAuthorize`). Omitted, only
	 * `cell_grant_create`'s own checks apply.
	 */
	authorize_grant_create?: CellGrantCreateAuthorize;
	/**
	 * Lets a scope's steward revoke (`CellGrantRevokeAuthorize`). Omitted, only a manager
	 * and an actor-shaped grant's own actor may.
	 */
	authorize_grant_revoke?: CellGrantRevokeAuthorize;
};

export interface CellGrantActionsOptions {
	/** The registry a role-shaped principal's role has to be in. */
	readonly roles: RoleRegistry;
}

export const to_cell_grant_json = (row: CellGrantRow): CellGrantJson => ({
	id: row.id,
	cell_id: row.cell_id,
	level: row.level,
	actor_id: row.actor_id,
	role: row.role,
	scope_id: row.scope_id,
	granted_by: row.granted_by,
	created_at: row.created_at
});

/** The audit metadata's principal. The table's CHECK holds a row to exactly one of the two shapes. */
const principal_from_row = (row: CellGrantRow): CellGrantPrincipalAuditMetadata =>
	row.actor_id !== null ? { actor_id: row.actor_id } : { role: row.role!, scope_id: row.scope_id };

/** The wire principal as the query takes it: an omitted `scope_id` becomes `null`, any scope. */
const to_query_principal = (
	principal: CellGrantCreateInput['principal']
): CellGrantPrincipalQueryInput => {
	if (principal.kind === 'actor') {
		return { kind: 'actor', actor_id: principal.actor_id };
	}
	return {
		kind: 'role',
		role: principal.role,
		scope_id: principal.scope_id ?? null
	};
};

/**
 * Refuse a grant to the cell's owner. A role-shaped principal passes, even a role the
 * owner holds, and so does any actor on a cell with no owner.
 */
const assert_principal_is_not_owner = (
	cell_created_by: Uuid | null,
	principal: CellGrantPrincipalQueryInput
): void => {
	if (principal.kind !== 'actor') return;
	if (cell_created_by === null) return;
	if (cell_created_by === principal.actor_id) {
		throw jsonrpc_errors.invalid_params('grant principal is the cell owner', {
			reason: ERROR_CELL_GRANT_PRINCIPAL_IS_OWNER
		});
	}
};

/**
 * Whether the mounted `CellGrantRevokeAuthorize` admits `auth` as the steward
 * of `grant`'s scope — `false` with no callback, for an actor-shaped grant,
 * and for a scopeless role grant, none of which reach it.
 */
const steward_admits_revoke = async (
	auth: RequestActorContext,
	grant: CellGrantRow,
	cell_created_by: Uuid | null,
	authorize: CellGrantRevokeAuthorize | undefined,
	ctx: ActionContext
): Promise<boolean> => {
	if (!authorize) return false;
	if (grant.actor_id !== null || grant.role === null || grant.scope_id === null) return false;
	return authorize(
		auth,
		{
			grant_id: grant.id,
			cell_id: grant.cell_id,
			cell_created_by,
			role: grant.role,
			scope_id: grant.scope_id,
			level: grant.level
		},
		ctx
	);
};

/** Create the three `cell_grant_*` RPC actions. */
export const create_cell_grant_actions = (
	deps: CellGrantActionDeps,
	options: CellGrantActionsOptions
): Array<RpcAction> => {
	const { authorize_grant_create, authorize_grant_revoke } = deps;
	const { roles } = options;

	const create_handler = async (
		input: CellGrantCreateInput,
		ctx: ActionActorContext
	): Promise<CellGrantCreateOutput> => {
		const auth = ctx.auth;
		await require_manageable_cell(ctx, auth, input.cell_id);
		const principal = to_query_principal(input.principal);
		// Role validity — only relevant for role-shaped principals; reject
		// before insert so dead grant rows nothing can match are foreclosed.
		if (principal.kind === 'role' && !roles.role_specs.has(principal.role)) {
			throw jsonrpc_errors.invalid_params(`unknown role "${principal.role}"`, {
				reason: ERROR_CELL_GRANT_UNKNOWN_ROLE
			});
		}
		// Actor validity, the actor twin of the role check: a missing actor, a
		// tombstoned one, and one on a removed account answer alike (no tombstone
		// oracle), so no grant waits to wake on an undelete. The grantee's
		// account row is held `FOR SHARE` to the commit, so a delete of it in
		// flight is waited for and seen, and one still to come waits for the
		// grant. After the manage gate, so a non-manager can't probe actors.
		if (principal.kind === 'actor') {
			const parties = await query_account_lock_live_parties(ctx, {
				actor_ids: [principal.actor_id]
			});
			if (!parties.actor_is_live(principal.actor_id)) {
				throw jsonrpc_errors.not_found('actor');
			}
		}
		// After the grantee's account row, before the grant row
		// (`lock_cell_for_grant_change`). Manage is read again under the lock.
		const cell = await lock_cell_for_grant_change(ctx, auth, input.cell_id);
		if (cell?.access !== 'manage') throw cell_not_found_error();
		// The consumer's gate, asked only of a manager past the spine's gates;
		// a refusal writes nothing.
		if (authorize_grant_create) {
			const allowed = await authorize_grant_create(
				auth,
				{
					cell_id: cell.id,
					cell_created_by: cell.created_by,
					level: input.level,
					principal
				},
				ctx
			);
			if (!allowed) {
				throw jsonrpc_errors.forbidden('cell grant is not permitted here', {
					reason: ERROR_CELL_GRANT_NOT_AUTHORIZED
				});
			}
		}
		assert_principal_is_not_owner(cell.created_by, principal);
		const row = await query_cell_grant_create(ctx, {
			cell_id: cell.id,
			level: input.level,
			principal,
			granted_by: auth.actor.id
		});
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_grant_create', {
			cell_id: row.cell_id,
			grant_id: row.id,
			level: row.level,
			principal: principal_from_row(row)
		} satisfies CellGrantCreateAuditMetadata);
		return { grant: to_cell_grant_json(row) };
	};

	const revoke_handler = async (
		input: CellGrantRevokeInput,
		ctx: ActionActorContext
	): Promise<CellGrantRevokeOutput> => {
		const auth = ctx.auth;
		const grant = await query_cell_grant_get(ctx, input.grant_id);
		if (!grant) {
			throw jsonrpc_errors.not_found('cell grant', { reason: ERROR_CELL_GRANT_NOT_FOUND });
		}
		// Decided on an unlocked read, so a refused caller takes no lock
		// (`lock_cell_for_grant_change`).
		const read = await query_cell_for_caller(ctx, auth, grant.cell_id);
		if (!read) {
			// Grant exists but its cell is gone (soft-deleted out from under
			// it). Treat as a grant miss for the IDOR mask.
			throw jsonrpc_errors.not_found('cell grant', { reason: ERROR_CELL_GRANT_NOT_FOUND });
		}
		const was_manager = read.access === 'manage';
		// Leaving a shared cell, open whatever the caller's level. An owner holds no
		// grant of their own (`assert_principal_is_not_owner`).
		const is_self_actor_grant = grant.actor_id !== null && grant.actor_id === auth.actor.id;
		// The steward of a scoped role grant's scope, asked only of a caller with
		// neither of the above — so a manager or self-revoker never consults it.
		const is_steward =
			!was_manager &&
			!is_self_actor_grant &&
			(await steward_admits_revoke(auth, grant, read.cell.created_by, authorize_grant_revoke, ctx));
		if (!was_manager && !is_self_actor_grant && !is_steward) {
			throw jsonrpc_errors.not_found('cell grant', { reason: ERROR_CELL_GRANT_NOT_FOUND });
		}
		// Before the grant row. Manage is read again under the lock.
		const cell = await lock_cell_for_grant_change(ctx, auth, grant.cell_id);
		if (!cell) {
			throw jsonrpc_errors.not_found('cell grant', { reason: ERROR_CELL_GRANT_NOT_FOUND });
		}
		const is_manager = cell.access === 'manage';
		if (!is_manager && !is_self_actor_grant && !is_steward) {
			throw jsonrpc_errors.not_found('cell grant', { reason: ERROR_CELL_GRANT_NOT_FOUND });
		}
		// A steward's admission was decided on the grant's level, so its delete
		// matches that level: a level change landing in between deletes nothing.
		const deleted = await query_cell_grant_delete(
			ctx,
			grant.id,
			is_steward ? grant.level : undefined
		);
		if (!deleted) {
			// Raced with another revoker, or (a steward's) with a level change.
			throw jsonrpc_errors.not_found('cell grant', { reason: ERROR_CELL_GRANT_NOT_FOUND });
		}
		// Read after the delete, for a self-revoker or a steward who may have been
		// admitted through nothing else. Always true for a manager.
		const after = await query_cell_access_for_caller(ctx, auth, cell.id);
		const still_admitted = after !== null && after !== 'none';
		const audit_metadata: CellGrantRevokeAuditMetadata = {
			cell_id: deleted.cell_id,
			grant_id: deleted.id,
			level: deleted.level,
			principal: principal_from_row(deleted),
			...(is_self_actor_grant ? { self: true as const } : {}),
			...(is_steward ? { steward: true as const } : {})
		};
		await emit_cell_audit(ctx, deps.audit, auth, 'cell_grant_revoke', audit_metadata);
		return { ok: true, still_admitted };
	};

	const find_handler = async (
		input: CellGrantFindInput,
		ctx: ActionActorContext
	): Promise<CellGrantFindOutput> => {
		const auth = ctx.auth;
		const { cell } = await require_manageable_cell(ctx, auth, input.cell_id);
		// the schema holds the cursor to the grammar; a `null` one is the first page
		const after =
			input.cursor != null
				? parse_find_page_cursor_admitted(input.cursor, CELL_GRANT_FIND_CURSOR_GRAMMAR).position
				: null;
		const limit = input.limit ?? CELL_GRANT_FIND_LIMIT_DEFAULT;
		const rows = await query_cell_grant_find_for_cell(ctx, cell.id, {
			// one past the page, to learn whether a next one exists
			limit: limit + 1,
			after
		});
		return to_find_page(rows, limit, to_cell_grant_json, CELL_GRANT_FIND_CURSOR_GRAMMAR.tags[0]!);
	};

	return [
		rpc_action(cell_grant_create_action_spec, create_handler),
		rpc_action(cell_grant_revoke_action_spec, revoke_handler),
		rpc_action(cell_grant_find_action_spec, find_handler)
	];
};
