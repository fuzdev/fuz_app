/**
 * Admin RPC action handlers — admin-only operations exposed on the JSON-RPC surface.
 *
 * Four action categories:
 *
 * - Account management: `admin_account_list`, `admin_session_list`,
 *   `admin_session_revoke_all`, `admin_token_revoke_all`, and
 *   `account_lockout_clear` (the login failure buckets, after the commit).
 * - Audit log reads: `audit_log_list`, `audit_log_role_grant_history`.
 * - Invite CRUD: `invite_create`, `invite_list`, `invite_delete`.
 * - App settings: `app_settings_get`, `app_settings_update`. The update
 *   handler writes the `app_settings` row in the database; signup reads the
 *   `open_signup` toggle fresh from that row on every request, so no
 *   in-memory state is shared between this surface and signup.
 *
 * The action specs themselves live in `auth/admin_action_specs.ts`. Mutations
 * emit matching audit events via `deps.audit.emit`.
 *
 * Authorization is declared at the spec level (`auth: {role: 'admin'}`) so
 * the RPC dispatcher enforces it before the handler runs and the generated
 * surface accurately reports the requirement. `role_grant_revoke` in
 * `auth/role_grant_offer_actions.ts` uses the same spec-level pattern even though its
 * sibling methods are authenticated-but-not-admin — the dispatcher checks
 * auth per-spec, so mixed-auth endpoints compose cleanly. Handler-level
 * gates are reserved for input-dependent elevation (e.g.
 * `role_grant_offer_list`/`_history` elevate to admin only when the caller
 * passes an `account_id` other than their own — an input-dependent check
 * the spec can't express).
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

/** Options for `create_admin_actions`. */
export interface AdminActionOptions {
	/**
	 * Role registry from `create_role_registry()`. Defaults to builtin
	 * roles only. Used to derive `grantable_roles` (the subset whose
	 * `RoleSpec.grant_paths` includes `'admin'`) returned by
	 * `admin_account_list`.
	 */
	roles?: RoleRegistry;
	/**
	 * The per-account failure limiter `account_lockout_clear` clears — the
	 * `login_account_rate_limiter` the account routes charge
	 * (`AppServerContext.login_account_rate_limiter`). Required, so a mount
	 * can't answer a clear that cleared nothing: `null` only where the
	 * account routes run with that limiter off too, and the clear is then
	 * the no-op it reports.
	 */
	login_account_rate_limiter: RateLimiter | null;
}

/**
 * Create the admin-only RPC actions.
 *
 * @param deps - `RevokingActionFactoryDeps` (`log`, `audit`,
 *   `connection_closer`). `log` drives RPC-internal error logging;
 *   `audit.emit` writes a success row in the request transaction and a
 *   failure row via the captured pool. The bound emitter
 *   encapsulates listener fan-out and the optional `AuditLogConfig`.
 *   `connection_closer` closes the target account's live connections after a
 *   revoke-all, delete, or purge commits.
 * @param options - role registry for `grantable_roles` derivation; the
 *   login failure limiter `account_lockout_clear` clears
 * @returns the `RpcAction` array to spread into a `create_rpc_endpoint` call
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

	/**
	 * Revoke every credential of one kind on an account — the body
	 * `session_revoke_all_handler` and `token_revoke_all_handler` share,
	 * differing only in the audit event and the revoke query.
	 */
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
				// `target_account_id` is null: it names an account the event
				// acted on, and a probed id names none. The probed value is
				// preserved under `metadata.attempted_account_id` for forensics.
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
		// Close the target account's live connections once the revoke has
		// committed — queued, so it never runs before the commit or on
		// rollback, and it does not depend on the audit write below. Queued at
		// every `count`, zero included. See
		// `account_actions.ts::session_revoke_handler`.
		queue_connection_close(ctx, connection_closer, {
			kind: 'account',
			account_id: input.account_id
		});
		// `audit_log` has no FK on its id columns, so a concurrent hard-delete
		// of `input.account_id` between the pre-check above and this emit only
		// leaves a success row naming an account that no longer exists; the
		// username join in `query_audit_log_list_with_usernames` is by value and
		// finds no username for it.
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

	// Clears the account's login and password-change failure buckets once the
	// success row commits, so a rolled-back clear clears nothing. A tombstoned
	// account is cleared like a live one; it still can't log in. The buckets
	// are this process's.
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

		// The issuer's account was read before this transaction. A delete
		// committed since creates nothing — refused as the dead credential it now
		// is, as `account_token_create` refuses it — and one still to commit
		// waits on the query's issuer lock, then deletes the invite with the
		// account's other unclaimed ones. Twin of the Rust handler's.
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
			// The probe key is a UUID, so a failure row leaks nothing an admin's
			// typo would (unlike `invite_create`'s email and username refusals,
			// which write none), and a real admin aiming at a missing invite is
			// forensic signal. Written through the pool, so it outlives the
			// rollback this refusal causes. Twin of the Rust handler's row.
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

	// Shared removability guard for `account_delete` / `account_purge`,
	// checked after auth + (for purge) confirm, before any mutation. Two
	// protections, each emitting a forensic `outcome: 'failure'` audit row
	// (fail-loud) before throwing 403:
	//   1. **Keeper** — the keeper account is never API-removable: auth +
	//      daemon-token resolution both pivot on it, so removing it bricks
	//      keeper/daemon auth with no recovery (keeper role is non-web-
	//      revocable and purge itself needs keeper auth). Out-of-band only.
	//   2. **Last admin** — the sole remaining *active* admin is protected
	//      (soft-deleted admins can't log in, so they don't count). The count
	//      locks the rows it counted, so two removals racing for the last two
	//      admins serialize and the second is refused — no web path re-grants
	//      a lost admin. `role_grant_revoke` guards the admin grant the same way.
	// A missing account holds neither role here and falls through to the
	// handler's own not-found path. `event_type` selects the audit event so
	// the failure row matches the operation in flight.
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
		// `_active_` variant: a tombstoned admin is already excluded from the
		// active count, so removing it can't drop the tally — guarding it would
		// falsely block (cannot_delete_last_admin) the removal of a soft-deleted
		// admin while another active admin exists. Keeper branch above stays
		// unconditional; the last-admin branch fires only for an *active* target.
		if (
			(await query_account_has_active_global_role(ctx, target_account_id, ROLE_ADMIN)) &&
			(await query_count_active_accounts_with_global_role_locked(ctx, ROLE_ADMIN)) <= 1
		) {
			await deny(ERROR_CANNOT_DELETE_LAST_ADMIN, `cannot ${verb} the last admin account`);
		}
	};

	// One `role_grant_offer_supersede` row per offer an account removal ended,
	// `reason: 'account_deleted'` and `cause_id` the removed account, whichever
	// side of the offer the account was on, then the notification to the offer's
	// other party — `audience`, the side the removed account is not on, with the
	// `cause_id` that side is sent; the account's own connections close with it.
	const emit_account_deleted_supersedes = async (
		ctx: ActionActorContext,
		target_account_id: Uuid,
		superseded: ReadonlyArray<SupersededOffer>,
		audience: SupersedeAudience
	): Promise<void> => {
		await emit_supersede_audits(ctx, deps.audit, superseded, 'account_deleted', target_account_id);
		queue_supersede_notifications(ctx, superseded, 'account_deleted', audience);
	};

	// Lock every pending offer the removal supersedes, both directions, in one
	// id-ordered statement before either supersede writes — the order every
	// multi-row offer write takes its rows in
	// (`query_role_grant_offer_lock_for_account_removal` has why).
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

	// Supersede every pending offer the removed account's actors made, audited
	// — the cascade a revoke runs on the revokee's offers. An offer records no
	// authority, so one outliving its grantor's account would still confer on
	// accept. Each recipient is told, sent its grantor's actor as `cause_id` — an
	// id it already holds, where the audit row's is the removed account's; the
	// grantor is the removed account.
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

	// Supersede every pending offer made to the removed account, account- or
	// actor-addressed, audited as the outgoing cascade is, each grantor told,
	// sent the removed account as `cause_id` (the offer's `to_account_id`). An
	// undelete restores a deleted account, so an offer left pending through the
	// delete would come back with it and could be accepted; a purge's cascade
	// would take the offers with no audit row and no word to their grantors.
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

	// Delete the unclaimed invites the removed account's actors issued, each
	// audited as an `invite_delete` call is — the remover's actor and account.
	// An invite records no authority, so one outliving its issuer's account
	// would still admit a signup; deleted, it answers a signup as a revoked one
	// does, and an undelete can't revive it.
	// A claimed invite is untouched.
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

	// Soft-delete an account (reversible tombstone). Self-or-admin:
	// deleting another account requires the admin role. A self-delete is
	// session-only — enforced here, not on the spec, whose gate stays open so
	// an admin deleting another account keeps any credential. Tombstones the
	// account + its actor(s), supersedes the pending offers its actors made and
	// the ones made to it (each offer's other party told), revokes
	// sessions/tokens, deletes the unclaimed
	// invites its actors issued, closes sockets, and
	// emits `account_delete` + one `actor_delete` per soft-deleted actor —
	// each carrying its identity snapshot. `delete` = soft.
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

	// The first phase of a soft delete: everything it locks before it writes.
	// Twin of the Rust spine's `account_delete_lock`, which consumers' race
	// tests run with `account_delete_apply`.
	const account_delete_lock = async (
		ctx: ActionActorContext,
		target_account_id: Uuid
	): Promise<void> => {
		// Keeper + last-admin guards (fail-loud, before the tombstone).
		await assert_account_removable(ctx, target_account_id, 'account_delete');
		// The target's row, then the guards again under it — as a purge does
		// (`account_purge_lock` has why): the guard's read of whether the
		// target is an admin took no lock, and an accept making it one can commit
		// before the tombstone takes the row. A row already gone or tombstoned
		// skips the second pass; the tombstone then finds nothing.
		if (await query_account_lock_live(ctx, target_account_id)) {
			await assert_account_removable(ctx, target_account_id, 'account_delete');
		}
	};

	// The second phase of a soft delete, after `account_delete_lock` in the
	// same transaction: the tombstone and its record. Twin of the Rust
	// spine's `account_delete_apply`.
	const account_delete_apply = async (
		ctx: ActionActorContext,
		target_account_id: Uuid
	): Promise<void> => {
		const auth = ctx.auth;
		// Snapshot actor names before the tombstone.
		const actors = await query_actors_by_account(ctx, target_account_id);
		const snapshot = await query_account_soft_delete(ctx, target_account_id, auth.actor.id);
		if (!snapshot) {
			// Missing or already soft-deleted — UUID probe key, failure audit is safe.
			await deps.audit.emit(ctx, {
				event_type: 'account_delete',
				outcome: 'failure',
				actor_id: auth.actor.id,
				account_id: auth.account.id,
				ip: ctx.client_ip,
				metadata: { reason: ERROR_ACCOUNT_NOT_FOUND, attempted_account_id: target_account_id }
			});
			throw jsonrpc_errors.not_found('account', { reason: ERROR_ACCOUNT_NOT_FOUND });
		}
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

	// An `account_purge` refusal of an account the purge doesn't find, audited
	// as the handler's own.
	const refuse_purge_not_found = async (
		ctx: ActionActorContext,
		target_account_id: Uuid
	): Promise<never> => {
		await deps.audit.emit(ctx, {
			event_type: 'account_purge',
			outcome: 'failure',
			actor_id: ctx.auth.actor.id,
			account_id: ctx.auth.account.id,
			ip: ctx.client_ip,
			metadata: { reason: ERROR_ACCOUNT_NOT_FOUND, attempted_account_id: target_account_id }
		});
		throw jsonrpc_errors.not_found('account', { reason: ERROR_ACCOUNT_NOT_FOUND });
	};

	// The first phase of a purge: everything it locks before it writes. Twin of
	// the Rust spine's `account_purge_lock`, which consumers' race tests run
	// with `account_purge_cascade`, holding between the two.
	const account_purge_lock = async (
		ctx: ActionActorContext,
		target_account_id: Uuid
	): Promise<void> => {
		// The purge lock first, holding nothing: two purges' cascades cross at
		// rows no row lock ahead of them covers, so purges take turns
		// (`query_account_purge_advisory_lock` has why). The last-admin guard then
		// runs only for an admin target, in `assert_account_removable`.
		await query_account_purge_advisory_lock(ctx);
		// Keeper + last-admin guards (fail-loud, before the cascade).
		await assert_account_removable(ctx, target_account_id, 'account_purge');
		// The account row before any write, as every writer of the account takes
		// it — `query_account_lock_for_purge` has why.
		if (!(await query_account_lock_for_purge(ctx, target_account_id))) {
			await refuse_purge_not_found(ctx, target_account_id);
		}
		// The guards again, under the row lock. The first read of whether the
		// target is an admin took no lock, and a purge holds no row of a
		// non-admin target before its own: an accept making it an admin, in
		// flight then, has committed by now (it holds the row this lock waited
		// on), and a revoke the accept's grant let pass may have ended every
		// other admin. For a target that was an admin, this count re-locks the
		// rows the first one holds; it reaches past them only for an admin made
		// in the window, the target or another — out of the guards' id order. A
		// deadlock error then rolls one of the two transactions back whole,
		// removing nothing: this purge, or the other, which may be a removal
		// that would have committed (it answers 503, `database unavailable`).
		await assert_account_removable(ctx, target_account_id, 'account_purge');
	};

	// The second phase of a purge, after `account_purge_lock` in the same
	// transaction: the cascade and its record. Twin of the Rust spine's
	// `account_purge_cascade`.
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
		// Before the cascade as well: it would delete the account's sessions and
		// tokens in its own plan's order, against a revoke or a sweep of the
		// same rows taking them in id order — the order these take them in.
		await query_session_revoke_all_for_account(ctx, target_account_id);
		await query_revoke_all_api_tokens_for_account(ctx, target_account_id);
		const snapshot =
			(await query_purge_account(ctx, target_account_id)) ??
			(await refuse_purge_not_found(ctx, target_account_id));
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

	// Hard-purge an account (keeper-only, irreversible). Fail-loud:
	// requires `confirm: true` + emits a WARN. Supersedes the account's pending
	// offers, both ways, as a delete does, before its cascade deletes the rows —
	// the audit rows and the notifications are what remain of them. Snapshots identity into
	// `account_purge` + per-actor `actor_purge` before the cascading delete
	// removes the rows — the `audit_log` id columns carry no FK, so the
	// purged ids survive on historical rows and the snapshots name them.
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

	// Reactivate a soft-deleted account (clears the tombstone). Admin-only —
	// the self path is unreachable (a tombstoned account can't authenticate).
	// Clears `deleted_at` on the account + its soft-deleted actor(s) and
	// emits `account_undelete` + one `actor_undelete` per reactivated actor.
	// The inverse of `delete` for the account, its actors and its role grants —
	// the delete leaves the grants as they were, inert while no credential of
	// the account authenticates — and for nothing the delete ended: revoked
	// sessions and tokens, superseded offers and deleted invites stay ended.
	const account_undelete_handler = async (
		input: AccountUndeleteInput,
		ctx: ActionActorContext
	): Promise<AccountUndeleteOutput> => {
		const auth = ctx.auth;
		// Snapshot actors (the listing includes soft-deleted rows) before
		// clearing the tombstones so names land in the per-actor events.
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
