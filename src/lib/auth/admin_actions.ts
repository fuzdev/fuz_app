/**
 * The handlers of the admin actions (`auth/admin_action_specs.ts`): accounts and their
 * credentials, the audit log, invites, and app settings.
 *
 * A mutation writes its success rows in its own transaction (`AuditEmitter.emit`). A
 * not-found refusal writes a failure row, and so does refusing to remove a keeper account or
 * the last admin. The other refusals here write none, such as an `invite_create` conflict.
 *
 * Twin of the Rust `fuz_auth/src/admin_action_specs.rs`.
 *
 * @module
 */

import { rpc_action, type ActionActorContext, type RpcAction } from '../actions/action_types.ts';
import { queue_connection_close } from '../actions/connection_closer.ts';
import { emit_after_commit } from '../http/pending_effects.ts';
import type { RateLimiter } from '../rate_limiter.ts';
import { login_account_rate_key, password_change_rate_key } from './account_rate_keys.ts';
import { credential_type_required_error } from '../actions/perform_action.ts';
import { jsonrpc_errors, ThrownJsonrpcError } from '../http/jsonrpc_errors.ts';
import {
	builtin_role_registry,
	list_roles_with_grant_path,
	ROLE_ADMIN,
	ROLE_KEEPER,
	type RoleRegistry
} from './role_schema.ts';
import { has_scoped_role } from './request_context.ts';
import {
	query_account_has_global_role,
	query_account_has_active_global_role,
	query_count_active_accounts_with_global_role_locked
} from './role_grant_queries.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { GRANT_PATH_ADMIN } from './grant_path_schema.ts';
import {
	query_role_grant_offer_lock_for_account_removal,
	query_role_grant_offer_supersede_incoming,
	query_role_grant_offer_supersede_outgoing
} from './role_grant_offer_queries.ts';
import type { SupersededOffer } from './role_grant_offer_schema.ts';
import { emit_supersede_audits } from './role_grant_offer_actions.ts';
import {
	queue_supersede_notifications,
	type SupersedeAudience
} from './role_grant_offer_notifications.ts';
import {
	query_account_by_email,
	query_account_by_id,
	query_account_by_username,
	query_account_purge_advisory_lock,
	query_account_lock_for_purge,
	query_account_lock_live,
	query_account_soft_delete,
	query_account_undelete,
	query_actor_soft_delete,
	query_actor_undelete,
	query_actors_by_account,
	query_admin_account_list,
	query_purge_account
} from './account_queries.ts';
import {
	query_session_list_all_active,
	query_session_revoke_all_for_account
} from './session_queries.ts';
import { query_revoke_all_api_tokens_for_account } from './api_token_queries.ts';
import {
	query_audit_log_list_role_grant_history,
	query_audit_log_list_with_usernames
} from './audit_log_queries.ts';
import { AUDIT_LOG_LIST_LIMIT_DEFAULT } from './audit_log_schema.ts';
import {
	InviteDuplicateError,
	InviteIssuerNotActiveError,
	query_create_invite,
	query_invite_delete_unclaimed,
	query_invite_delete_unclaimed_by_creators,
	query_invite_list_all_with_usernames
} from './invite_queries.ts';
import { parse_list_page_cursor_admitted } from '../db/list_page.ts';
import { ADMIN_SESSION_LIST_CURSOR_GRAMMAR } from './account_schema.ts';
import { INVITE_LIST_CURSOR_GRAMMAR } from './invite_schema.ts';
import {
	query_app_settings_load,
	query_app_settings_load_with_username,
	query_app_settings_update
} from './app_settings_queries.ts';
import type { RevokingActionFactoryDeps } from './deps.ts';
import {
	ERROR_ACCOUNT_NOT_FOUND,
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_INSUFFICIENT_PERMISSIONS,
	ERROR_INVITE_ACCOUNT_EXISTS_EMAIL,
	ERROR_INVITE_ACCOUNT_EXISTS_USERNAME,
	ERROR_INVITE_DUPLICATE,
	ERROR_INVITE_NOT_FOUND
} from '../http/error_schemas.ts';
import {
	admin_account_list_action_spec,
	admin_session_list_action_spec,
	admin_session_revoke_all_action_spec,
	admin_token_revoke_all_action_spec,
	audit_log_list_action_spec,
	audit_log_role_grant_history_action_spec,
	invite_create_action_spec,
	invite_list_action_spec,
	invite_delete_action_spec,
	ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT,
	INVITE_LIST_LIMIT_DEFAULT,
	ADMIN_SESSION_LIST_LIMIT_DEFAULT,
	account_delete_action_spec,
	account_purge_action_spec,
	account_undelete_action_spec,
	account_lockout_clear_action_spec,
	app_settings_get_action_spec,
	app_settings_update_action_spec,
	ERROR_PURGE_NOT_CONFIRMED,
	ERROR_CANNOT_DELETE_KEEPER,
	ERROR_CANNOT_DELETE_LAST_ADMIN,
	type AccountDeleteInput,
	type AccountDeleteOutput,
	type AccountPurgeInput,
	type AccountPurgeOutput,
	type AccountUndeleteInput,
	type AccountUndeleteOutput,
	type AccountLockoutClearInput,
	type AccountLockoutClearOutput,
	type AdminAccountListInput,
	type AdminAccountListOutput,
	type AdminSessionListInput,
	type AdminSessionListOutput,
	type AdminSessionRevokeAllInput,
	type AdminSessionRevokeAllOutput,
	type AdminTokenRevokeAllInput,
	type AdminTokenRevokeAllOutput,
	type AuditLogListInput,
	type AuditLogListOutput,
	type AuditLogRoleGrantHistoryInput,
	type AuditLogRoleGrantHistoryOutput,
	type InviteCreateInput,
	type InviteCreateOutput,
	type InviteListInput,
	type InviteListOutput,
	type InviteDeleteInput,
	type InviteDeleteOutput,
	type AppSettingsGetInput,
	type AppSettingsGetOutput,
	type AppSettingsUpdateInput,
	type AppSettingsUpdateOutput
} from './admin_action_specs.ts';

export interface AdminActionOptions {
	/**
	 * The registry `admin_account_list` derives its `grantable_roles` from.
	 *
	 * @default builtin_role_registry
	 */
	roles?: RoleRegistry;
	/**
	 * The per-account failure limiter `account_lockout_clear` clears. Pass the one the
	 * account routes charge (`AppServerContext.login_account_rate_limiter`), and `null` only
	 * when they have none. With any other value the action still reports success, and the
	 * lockout stays.
	 */
	login_account_rate_limiter: RateLimiter | null;
}

/**
 * Create the handlers of `all_admin_action_specs`, to spread into an RPC endpoint's
 * actions. `create_standard_rpc_actions` includes them.
 */
export const create_admin_actions = (
	deps: RevokingActionFactoryDeps,
	options: AdminActionOptions
): Array<RpcAction> => {
	const roles = options.roles ?? builtin_role_registry;
	// the roles the UI's global offer control can confer
	const grantable_roles = list_roles_with_grant_path(roles.role_specs, GRANT_PATH_ADMIN);
	const { connection_closer } = deps;
	const { login_account_rate_limiter } = options;

	const account_list_handler = async (
		input: AdminAccountListInput,
		ctx: ActionActorContext
	): Promise<AdminAccountListOutput> => {
		const accounts = await query_admin_account_list(ctx, {
			// the query reads `null` as no limit
			limit: input.limit ?? ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT,
			offset: input.offset,
			include_deleted: input.include_deleted
		});
		return { accounts, grantable_roles };
	};

	const session_list_handler = async (
		input: AdminSessionListInput,
		ctx: ActionActorContext
	): Promise<AdminSessionListOutput> =>
		query_session_list_all_active(
			ctx,
			input.limit ?? ADMIN_SESSION_LIST_LIMIT_DEFAULT,
			input.cursor
				? parse_list_page_cursor_admitted(input.cursor, ADMIN_SESSION_LIST_CURSOR_GRAMMAR).position
				: null
		);

	/** Revoke every credential of one kind on an account, for the two revoke-all handlers. */
	const revoke_all_for_account = async (
		event_type: 'session_revoke_all' | 'token_revoke_all',
		revoke: (deps: QueryDeps, account_id: string) => Promise<number>,
		input: { account_id: Uuid },
		ctx: ActionActorContext
	): Promise<{ ok: true; count: number }> => {
		const auth = ctx.auth;
		const account = await query_account_by_id(ctx, input.account_id);
		if (!account) {
			await deps.audit.emit(ctx, {
				event_type,
				outcome: 'failure',
				account_id: auth.account.id,
				// no live account has the id, so it goes in the metadata alone
				target_account_id: null,
				ip: ctx.client_ip,
				metadata: {
					reason: ERROR_ACCOUNT_NOT_FOUND,
					attempted_account_id: input.account_id
				}
			});
			throw jsonrpc_errors.not_found('account', { reason: ERROR_ACCOUNT_NOT_FOUND });
		}
		const count = await revoke(ctx, input.account_id);
		// Queued at a zero `count` too: another kind of credential can have connections open.
		queue_connection_close(ctx, connection_closer, {
			kind: 'account',
			account_id: input.account_id
		});
		// `audit_log` has no FK on its id columns, so a purge since the check above
		// can't fail this
		await deps.audit.emit(ctx, {
			event_type,
			account_id: auth.account.id,
			target_account_id: input.account_id,
			ip: ctx.client_ip,
			metadata: { count }
		});
		return { ok: true, count };
	};

	const session_revoke_all_handler = (
		input: AdminSessionRevokeAllInput,
		ctx: ActionActorContext
	): Promise<AdminSessionRevokeAllOutput> =>
		revoke_all_for_account('session_revoke_all', query_session_revoke_all_for_account, input, ctx);

	const token_revoke_all_handler = (
		input: AdminTokenRevokeAllInput,
		ctx: ActionActorContext
	): Promise<AdminTokenRevokeAllOutput> =>
		revoke_all_for_account('token_revoke_all', query_revoke_all_api_tokens_for_account, input, ctx);

	const lockout_clear_handler = async (
		input: AccountLockoutClearInput,
		ctx: ActionActorContext
	): Promise<AccountLockoutClearOutput> => {
		const auth = ctx.auth;
		const account = await query_account_by_id(ctx, input.account_id);
		if (!account) {
			await deps.audit.emit(ctx, {
				event_type: 'account_lockout_clear',
				outcome: 'failure',
				account_id: auth.account.id,
				target_account_id: null,
				ip: ctx.client_ip,
				metadata: {
					reason: ERROR_ACCOUNT_NOT_FOUND,
					attempted_account_id: input.account_id
				}
			});
			throw jsonrpc_errors.not_found('account', { reason: ERROR_ACCOUNT_NOT_FOUND });
		}
		await deps.audit.emit(ctx, {
			event_type: 'account_lockout_clear',
			account_id: auth.account.id,
			target_account_id: input.account_id,
			ip: ctx.client_ip
		});
		emit_after_commit(ctx, () => {
			login_account_rate_limiter?.reset(login_account_rate_key(input.account_id));
			login_account_rate_limiter?.reset(password_change_rate_key(input.account_id));
		});
		return { ok: true };
	};

	const audit_log_list_handler = async (
		input: AuditLogListInput,
		ctx: ActionActorContext
	): Promise<AuditLogListOutput> => {
		const events = await query_audit_log_list_with_usernames(ctx, {
			event_type: input.event_type ?? undefined,
			outcome: input.outcome ?? undefined,
			account_id: input.account_id ?? undefined,
			limit: input.limit ?? AUDIT_LOG_LIST_LIMIT_DEFAULT,
			offset: input.offset ?? 0,
			since_seq: input.since_seq ?? undefined
		});
		return { events };
	};

	const audit_log_role_grant_history_handler = async (
		input: AuditLogRoleGrantHistoryInput,
		ctx: ActionActorContext
	): Promise<AuditLogRoleGrantHistoryOutput> => {
		const events = await query_audit_log_list_role_grant_history(
			ctx,
			input.limit ?? AUDIT_LOG_LIST_LIMIT_DEFAULT,
			input.offset ?? 0
		);
		return { events };
	};

	const invite_create_handler = async (
		input: InviteCreateInput,
		ctx: ActionActorContext
	): Promise<InviteCreateOutput> => {
		const auth = ctx.auth;
		const email = input.email ?? null;
		const username = input.username ?? null;

		if (username) {
			const existing = await query_account_by_username(ctx, username);
			if (existing) {
				throw jsonrpc_errors.conflict('an account already exists with that username', {
					reason: ERROR_INVITE_ACCOUNT_EXISTS_USERNAME
				});
			}
		}
		if (email) {
			const existing = await query_account_by_email(ctx, email);
			if (existing) {
				throw jsonrpc_errors.conflict('an account already exists with that email', {
					reason: ERROR_INVITE_ACCOUNT_EXISTS_EMAIL
				});
			}
		}

		// The issuer was read before this transaction. One removed since is refused
		// as the dead credential it now is, as `account_token_create` does.
		let invite;
		try {
			invite = await query_create_invite(ctx, {
				email,
				username,
				created_by: auth.actor.id
			});
		} catch (err: unknown) {
			if (err instanceof InviteIssuerNotActiveError) {
				throw jsonrpc_errors.unauthenticated('unauthenticated', {
					reason: ERROR_AUTHENTICATION_REQUIRED
				});
			}
			if (err instanceof InviteDuplicateError) {
				throw jsonrpc_errors.conflict('an unclaimed invite already exists', {
					reason: ERROR_INVITE_DUPLICATE
				});
			}
			throw err;
		}

		await deps.audit.emit(ctx, {
			event_type: 'invite_create',
			actor_id: auth.actor.id,
			account_id: auth.account.id,
			ip: ctx.client_ip,
			metadata: { invite_id: invite.id, email, username }
		});
		return { ok: true, invite };
	};

	const invite_list_handler = async (
		input: InviteListInput,
		ctx: ActionActorContext
	): Promise<InviteListOutput> =>
		query_invite_list_all_with_usernames(
			ctx,
			input.limit ?? INVITE_LIST_LIMIT_DEFAULT,
			input.cursor
				? parse_list_page_cursor_admitted(input.cursor, INVITE_LIST_CURSOR_GRAMMAR).position
				: null
		);

	const invite_delete_handler = async (
		input: InviteDeleteInput,
		ctx: ActionActorContext
	): Promise<InviteDeleteOutput> => {
		const auth = ctx.auth;
		const deleted = await query_invite_delete_unclaimed(ctx, input.invite_id);
		if (!deleted) {
			// a uuid probe leaks nothing, unlike the email or username of a refused
			// `invite_create`, which writes no row
			await deps.audit.emit(ctx, {
				event_type: 'invite_delete',
				outcome: 'failure',
				actor_id: auth.actor.id,
				account_id: auth.account.id,
				ip: ctx.client_ip,
				metadata: { reason: ERROR_INVITE_NOT_FOUND, attempted_invite_id: input.invite_id }
			});
			throw jsonrpc_errors.not_found('invite', { reason: ERROR_INVITE_NOT_FOUND });
		}
		await deps.audit.emit(ctx, {
			event_type: 'invite_delete',
			actor_id: auth.actor.id,
			account_id: auth.account.id,
			ip: ctx.client_ip,
			metadata: { invite_id: input.invite_id }
		});
		return { ok: true };
	};

	/**
	 * Refuse to remove a keeper account or the last active admin, writing a failure row
	 * (`ERROR_CANNOT_DELETE_KEEPER`, `ERROR_CANNOT_DELETE_LAST_ADMIN`). An account that
	 * doesn't exist passes, and the caller's own not-found refusal answers it.
	 *
	 * For an admin target it locks every active admin's rows until the transaction ends.
	 * `docs/security.md` §Last-admin guard has when to run it.
	 */
	const assert_account_removable = async (
		ctx: ActionActorContext,
		target_account_id: Uuid,
		event_type: 'account_delete' | 'account_purge'
	): Promise<void> => {
		const auth = ctx.auth;
		const deny = async (
			reason: typeof ERROR_CANNOT_DELETE_KEEPER | typeof ERROR_CANNOT_DELETE_LAST_ADMIN,
			message: string
		): Promise<never> => {
			await deps.audit.emit(ctx, {
				event_type,
				outcome: 'failure',
				actor_id: auth.actor.id,
				account_id: auth.account.id,
				target_account_id,
				ip: ctx.client_ip,
				metadata: { reason }
			});
			throw jsonrpc_errors.forbidden(message, { reason });
		};
		const verb = event_type === 'account_purge' ? 'purge' : 'delete';
		if (await query_account_has_global_role(ctx, target_account_id, ROLE_KEEPER)) {
			await deny(ERROR_CANNOT_DELETE_KEEPER, `cannot ${verb} the keeper account`);
		}
		// The `_active_` variant: the count leaves out a tombstoned admin, so
		// removing one can't lower it. The keeper check above counts tombstoned
		// holders on purpose.
		if (
			(await query_account_has_active_global_role(ctx, target_account_id, ROLE_ADMIN)) &&
			(await query_count_active_accounts_with_global_role_locked(ctx, ROLE_ADMIN)) <= 1
		) {
			await deny(ERROR_CANNOT_DELETE_LAST_ADMIN, `cannot ${verb} the last admin account`);
		}
	};

	/**
	 * Write the audit row of each offer an account removal superseded, then queue the
	 * notification to the offer's other party, which `audience` names. The removed account
	 * isn't told: its connections close.
	 */
	const emit_account_deleted_supersedes = async (
		ctx: ActionActorContext,
		target_account_id: Uuid,
		superseded: ReadonlyArray<SupersededOffer>,
		audience: SupersedeAudience
	): Promise<void> => {
		await emit_supersede_audits(ctx, deps.audit, superseded, 'account_deleted', target_account_id);
		queue_supersede_notifications(ctx, superseded, 'account_deleted', audience);
	};

	/**
	 * Lock every pending offer the removal supersedes, before either supersede
	 * (`query_role_grant_offer_lock_for_account_removal`).
	 */
	const lock_removed_account_offers = (
		ctx: ActionActorContext,
		target_account_id: Uuid,
		actors: ReadonlyArray<{ id: Uuid }>
	): Promise<void> =>
		query_role_grant_offer_lock_for_account_removal(
			ctx,
			target_account_id,
			actors.map((a) => a.id)
		);

	/**
	 * Supersede every pending offer the removed account's actors made. Each recipient is sent
	 * the grantor's actor id as `cause_id`, which it already holds. The audit row's `cause_id`
	 * is the removed account's id.
	 */
	const cancel_outgoing_offers = async (
		ctx: ActionActorContext,
		target_account_id: Uuid,
		actors: ReadonlyArray<{ id: Uuid }>
	): Promise<void> => {
		const superseded = await query_role_grant_offer_supersede_outgoing(
			ctx,
			actors.map((a) => a.id)
		);
		await emit_account_deleted_supersedes(ctx, target_account_id, superseded, {
			grantor: null,
			recipient: { kind: 'from_actor' }
		});
	};

	/**
	 * Supersede every pending offer made to the removed account or its actors. Left pending,
	 * an offer would come back with an undelete
	 * (`query_role_grant_offer_supersede_incoming`).
	 */
	const cancel_incoming_offers = async (
		ctx: ActionActorContext,
		target_account_id: Uuid
	): Promise<void> => {
		const superseded = await query_role_grant_offer_supersede_incoming(ctx, target_account_id);
		await emit_account_deleted_supersedes(ctx, target_account_id, superseded, {
			grantor: { kind: 'id', id: target_account_id },
			recipient: null
		});
	};

	/**
	 * Delete the unclaimed invites the removed account's actors issued, which would still
	 * admit a signup. Each gets an `invite_delete` row, as the remover's.
	 */
	const void_unclaimed_invites = async (
		ctx: ActionActorContext,
		actors: ReadonlyArray<{ id: Uuid }>
	): Promise<void> => {
		const invite_ids = await query_invite_delete_unclaimed_by_creators(
			ctx,
			actors.map((a) => a.id)
		);
		for (const invite_id of invite_ids) {
			await deps.audit.emit(ctx, {
				event_type: 'invite_delete',
				actor_id: ctx.auth.actor.id,
				account_id: ctx.auth.account.id,
				ip: ctx.client_ip,
				metadata: { invite_id }
			});
		}
	};

	const account_delete_handler = async (
		input: AccountDeleteInput,
		ctx: ActionActorContext
	): Promise<AccountDeleteOutput> => {
		const auth = ctx.auth;
		// `Uuid` outputs lowercase, the form `auth.account.id` is in, so an
		// uppercased own id still reads as self
		const target_account_id = input.account_id ?? auth.account.id;
		// Self path: a session only (API and daemon tokens alike), with the
		// dispatcher's own credential-type refusal, before the guards below say
		// anything about the account — a leaked token can't end its own account.
		if (target_account_id === auth.account.id && ctx.credential_type !== 'session') {
			const refusal = credential_type_required_error(['session']);
			throw new ThrownJsonrpcError(refusal.code, refusal.message, refusal.data);
		}
		// Self-or-admin elevation: deleting someone else needs the **global**
		// admin grant — a scoped `admin` row confers no cross-account authority.
		if (target_account_id !== auth.account.id && !has_scoped_role(auth, ROLE_ADMIN, null)) {
			throw jsonrpc_errors.forbidden('cannot delete another account', {
				reason: ERROR_INSUFFICIENT_PERMISSIONS
			});
		}
		await account_delete_lock(ctx, target_account_id);
		await account_delete_apply(ctx, target_account_id);
		return { ok: true, deleted: true };
	};

	/**
	 * Refuse a removal whose target account doesn't exist or, for a delete, is already
	 * tombstoned, writing a failure row.
	 */
	const refuse_account_not_found = async (
		ctx: ActionActorContext,
		target_account_id: Uuid,
		event_type: 'account_delete' | 'account_purge'
	): Promise<never> => {
		await deps.audit.emit(ctx, {
			event_type,
			outcome: 'failure',
			actor_id: ctx.auth.actor.id,
			account_id: ctx.auth.account.id,
			ip: ctx.client_ip,
			metadata: { reason: ERROR_ACCOUNT_NOT_FOUND, attempted_account_id: target_account_id }
		});
		throw jsonrpc_errors.not_found('account', { reason: ERROR_ACCOUNT_NOT_FOUND });
	};

	/**
	 * What a soft delete locks before it writes: the removal guards' rows, then the target's,
	 * with the guards run again under it (`docs/security.md` §Last-admin guard).
	 */
	const account_delete_lock = async (
		ctx: ActionActorContext,
		target_account_id: Uuid
	): Promise<void> => {
		await assert_account_removable(ctx, target_account_id, 'account_delete');
		// A lock that found no live row holds nothing: an undelete could commit
		// next, and the tombstone would take an account no guard counted.
		if (!(await query_account_lock_live(ctx, target_account_id))) {
			await refuse_account_not_found(ctx, target_account_id, 'account_delete');
		}
		// An accept can have made the target an admin since the first pass.
		await assert_account_removable(ctx, target_account_id, 'account_delete');
	};

	/** The writes of a soft delete, after `account_delete_lock` in the same transaction. */
	const account_delete_apply = async (
		ctx: ActionActorContext,
		target_account_id: Uuid
	): Promise<void> => {
		const auth = ctx.auth;
		const actors = await query_actors_by_account(ctx, target_account_id);
		// The row is locked live since `account_delete_lock`, so no removal lands
		// first; the same refusal if one ever does.
		const snapshot =
			(await query_account_soft_delete(ctx, target_account_id, auth.actor.id)) ??
			(await refuse_account_not_found(ctx, target_account_id, 'account_delete'));
		await lock_removed_account_offers(ctx, target_account_id, actors);
		await cancel_outgoing_offers(ctx, target_account_id, actors);
		await cancel_incoming_offers(ctx, target_account_id);
		const soft_deleted_actors = [];
		for (const actor of actors) {
			if (await query_actor_soft_delete(ctx, actor.id, auth.actor.id)) {
				soft_deleted_actors.push(actor);
			}
		}
		await query_session_revoke_all_for_account(ctx, target_account_id);
		await query_revoke_all_api_tokens_for_account(ctx, target_account_id);
		await void_unclaimed_invites(ctx, actors);
		// The tombstone ends every credential of the account; its connections
		// close once that has committed.
		queue_connection_close(ctx, connection_closer, {
			kind: 'account',
			account_id: target_account_id
		});
		await deps.audit.emit(ctx, {
			event_type: 'account_delete',
			actor_id: auth.actor.id,
			account_id: auth.account.id,
			target_account_id,
			ip: ctx.client_ip,
			metadata: { username: snapshot.username, email: snapshot.email }
		});
		for (const actor of soft_deleted_actors) {
			await deps.audit.emit(ctx, {
				event_type: 'actor_delete',
				actor_id: auth.actor.id,
				account_id: auth.account.id,
				target_account_id,
				target_actor_id: actor.id,
				ip: ctx.client_ip,
				metadata: { name: actor.name }
			});
		}
	};

	/**
	 * What a purge locks before it writes: the lock purges take turns on, the removal guards'
	 * rows, then the target's, with the guards run again under it (`docs/security.md`
	 * §Last-admin guard).
	 */
	const account_purge_lock = async (
		ctx: ActionActorContext,
		target_account_id: Uuid
	): Promise<void> => {
		// first, while the transaction holds no row
		await query_account_purge_advisory_lock(ctx);
		await assert_account_removable(ctx, target_account_id, 'account_purge');
		// The account row before any write (`query_account_lock_for_purge` has why).
		if (!(await query_account_lock_for_purge(ctx, target_account_id))) {
			await refuse_account_not_found(ctx, target_account_id, 'account_purge');
		}
		// An accept can have made the target an admin since the first pass.
		await assert_account_removable(ctx, target_account_id, 'account_purge');
	};

	/** The writes of a purge, after `account_purge_lock` in the same transaction. */
	const account_purge_cascade = async (
		ctx: ActionActorContext,
		target_account_id: Uuid
	): Promise<void> => {
		const auth = ctx.auth;
		// Snapshot actors before the cascade removes them.
		const actors = await query_actors_by_account(ctx, target_account_id);
		// Before the cascade, whose `ON DELETE CASCADE` would take the offers
		// with no audit row and no notification, the ones the account made and
		// the ones made to it. After the account row: an offer create from or to
		// the account takes that row first, so it has committed or waits.
		await lock_removed_account_offers(ctx, target_account_id, actors);
		await cancel_outgoing_offers(ctx, target_account_id, actors);
		await cancel_incoming_offers(ctx, target_account_id);
		// Before the cascade too: `invite.created_by` is `ON DELETE SET NULL`, so
		// the cascade would leave the account's unclaimed invites usable.
		await void_unclaimed_invites(ctx, actors);
		// Before the cascade as well, which would lock the sessions and tokens in
		// its plan's order and could deadlock with a revoke or a sweep. These lock
		// them in id order.
		await query_session_revoke_all_for_account(ctx, target_account_id);
		await query_revoke_all_api_tokens_for_account(ctx, target_account_id);
		const snapshot =
			(await query_purge_account(ctx, target_account_id)) ??
			(await refuse_account_not_found(ctx, target_account_id, 'account_purge'));
		// The cascade removed every credential of the account; its connections
		// close once that has committed.
		queue_connection_close(ctx, connection_closer, {
			kind: 'account',
			account_id: target_account_id
		});
		deps.log.warn(
			`account hard-purged (irreversible cascading delete): ${target_account_id} by actor ${
				auth.actor.id
			}`
		);
		await deps.audit.emit(ctx, {
			event_type: 'account_purge',
			actor_id: auth.actor.id,
			account_id: auth.account.id,
			target_account_id,
			ip: ctx.client_ip,
			metadata: { username: snapshot.username, email: snapshot.email }
		});
		for (const actor of actors) {
			await deps.audit.emit(ctx, {
				event_type: 'actor_purge',
				actor_id: auth.actor.id,
				account_id: auth.account.id,
				target_account_id,
				target_actor_id: actor.id,
				ip: ctx.client_ip,
				metadata: { name: actor.name }
			});
		}
	};

	const account_purge_handler = async (
		input: AccountPurgeInput,
		ctx: ActionActorContext
	): Promise<AccountPurgeOutput> => {
		// Fail-loud: refuse the irreversible purge without explicit confirm.
		if (input.confirm !== true) {
			throw jsonrpc_errors.invalid_params('purge requires confirm: true', {
				reason: ERROR_PURGE_NOT_CONFIRMED
			});
		}
		await account_purge_lock(ctx, input.account_id);
		await account_purge_cascade(ctx, input.account_id);
		return { ok: true, purged: true };
	};

	const account_undelete_handler = async (
		input: AccountUndeleteInput,
		ctx: ActionActorContext
	): Promise<AccountUndeleteOutput> => {
		const auth = ctx.auth;
		// tombstoned actors are included
		const actors = await query_actors_by_account(ctx, input.account_id);
		const snapshot = await query_account_undelete(ctx, input.account_id);
		if (!snapshot) {
			// Missing or not soft-deleted — UUID probe key, failure audit is safe.
			await deps.audit.emit(ctx, {
				event_type: 'account_undelete',
				outcome: 'failure',
				actor_id: auth.actor.id,
				account_id: auth.account.id,
				ip: ctx.client_ip,
				metadata: { reason: ERROR_ACCOUNT_NOT_FOUND, attempted_account_id: input.account_id }
			});
			throw jsonrpc_errors.not_found('account', { reason: ERROR_ACCOUNT_NOT_FOUND });
		}
		const undeleted_actors = [];
		for (const actor of actors) {
			if (await query_actor_undelete(ctx, actor.id)) {
				undeleted_actors.push(actor);
			}
		}
		await deps.audit.emit(ctx, {
			event_type: 'account_undelete',
			actor_id: auth.actor.id,
			account_id: auth.account.id,
			target_account_id: input.account_id,
			ip: ctx.client_ip,
			metadata: { username: snapshot.username, email: snapshot.email }
		});
		for (const actor of undeleted_actors) {
			await deps.audit.emit(ctx, {
				event_type: 'actor_undelete',
				actor_id: auth.actor.id,
				account_id: auth.account.id,
				target_account_id: input.account_id,
				target_actor_id: actor.id,
				ip: ctx.client_ip,
				metadata: { name: actor.name }
			});
		}
		return { ok: true, undeleted: true };
	};

	const actions: Array<RpcAction> = [
		rpc_action(admin_account_list_action_spec, account_list_handler),
		rpc_action(account_delete_action_spec, account_delete_handler),
		rpc_action(account_purge_action_spec, account_purge_handler),
		rpc_action(account_undelete_action_spec, account_undelete_handler),
		rpc_action(account_lockout_clear_action_spec, lockout_clear_handler),
		rpc_action(admin_session_list_action_spec, session_list_handler),
		rpc_action(admin_session_revoke_all_action_spec, session_revoke_all_handler),
		rpc_action(admin_token_revoke_all_action_spec, token_revoke_all_handler),
		rpc_action(audit_log_list_action_spec, audit_log_list_handler),
		rpc_action(audit_log_role_grant_history_action_spec, audit_log_role_grant_history_handler),
		rpc_action(invite_create_action_spec, invite_create_handler),
		rpc_action(invite_list_action_spec, invite_list_handler),
		rpc_action(invite_delete_action_spec, invite_delete_handler)
	];

	const app_settings_get_handler = async (
		_input: AppSettingsGetInput,
		ctx: ActionActorContext
	): Promise<AppSettingsGetOutput> => {
		const settings = await query_app_settings_load_with_username(ctx);
		return { settings };
	};

	const app_settings_update_handler = async (
		input: AppSettingsUpdateInput,
		ctx: ActionActorContext
	): Promise<AppSettingsUpdateOutput> => {
		const auth = ctx.auth;
		// Read the prior value for the audit row before writing the new one.
		const { open_signup: old_value } = await query_app_settings_load(ctx);
		await query_app_settings_update(ctx, input.open_signup, auth.actor.id);

		await deps.audit.emit(ctx, {
			event_type: 'app_settings_update',
			account_id: auth.account.id,
			ip: ctx.client_ip,
			metadata: {
				setting: 'open_signup',
				old_value,
				new_value: input.open_signup
			}
		});
		const settings = await query_app_settings_load_with_username(ctx);
		return { ok: true, settings };
	};

	actions.push(
		rpc_action(app_settings_get_action_spec, app_settings_get_handler),
		rpc_action(app_settings_update_action_spec, app_settings_update_handler)
	);

	return actions;
};
