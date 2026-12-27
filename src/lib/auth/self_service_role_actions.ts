/**
 * The self-service role toggle: `self_service_role_set` takes `{role, enabled}` and
 * grants the caller an eligible role, globally, or revokes it. Enabling a role already
 * held, or disabling one not held, answers `changed: false`.
 *
 * A role outside the eligible set (`SelfServiceRoleActionsOptions.eligible_roles`) is
 * refused 403 `role_not_self_service_eligible`.
 *
 * **An admin's revoke sticks.** Enabling a role is refused 403
 * `role_self_service_revoked` while an admin's revoke of the account's global grant of
 * it stands (`query_account_global_role_revoke_stands`). An expiry or the account's own
 * disable never sticks, and a later grant from outside the account
 * (`role_grant_assign`, an accepted offer) clears the revoke. Each refusal writes a
 * `role_grant_create` failure row with the wire `reason`.
 *
 * A toggle's `role_grant_create` and `role_grant_revoke` audit rows carry
 * `self_service: true`, which tells them from an admin's.
 *
 * The specs and schemas are in `auth/self_service_role_action_specs.ts`, which client
 * codegen can import without the query layer.
 *
 * @module
 */

import { is } from '@fuzdev/fuz_schema/schema.ts';

import { rpc_action, type ActionActorContext, type RpcAction } from '../actions/action_types.ts';
import { queue_connection_close } from '../actions/connection_closer.ts';
import { unauthenticated_error } from '../actions/perform_action.ts';
import { jsonrpc_errors, ThrownJsonrpcError } from '../http/jsonrpc_errors.ts';
import {
	is_builtin_role,
	list_roles_with_grant_path,
	RoleName,
	type RoleRegistry
} from './role_schema.ts';
import { GRANT_PATH_SELF_SERVICE } from './grant_path_schema.ts';
import type { RevokingActionFactoryDeps } from './deps.ts';
import {
	query_account_global_role_revoke_stands,
	query_create_role_grant
} from './role_grant_queries.ts';
import { query_account_lock_live } from './account_queries.ts';
import { query_revoke_role_grant } from './role_grant_offer_queries.ts';
import { role_grant_audit_metadata } from './audit_log_schema.ts';
import {
	admin_offer_authorize,
	create_offer_grantor_check,
	emit_supersede_audits,
	type RoleGrantOfferCreateAuthorize
} from './role_grant_offer_actions.ts';
import { has_scoped_role } from './request_context.ts';
import {
	queue_supersede_notifications,
	type SupersedeCause
} from './role_grant_offer_notifications.ts';
import {
	ERROR_ROLE_NOT_SELF_SERVICE_ELIGIBLE,
	ERROR_ROLE_SELF_SERVICE_REVOKED,
	self_service_role_set_action_spec,
	type SelfServiceRoleSetInput,
	type SelfServiceRoleSetOutput
} from './self_service_role_action_specs.ts';

/**
 * Refuse an eligible set that names a builtin role (`admin`, `keeper`), whose authority
 * is instance-wide.
 *
 * The Rust spine has no such check and needs none: it takes no list, and reads
 * eligibility from its role registry (`RoleRegistry::is_self_service_grantable`), where a
 * builtin can't be redeclared with the self-service path.
 *
 * @throws Error on a builtin role or a name outside the role grammar
 */
export const validate_self_service_eligible_roles = (roles: Iterable<string>): void => {
	for (const role of roles) {
		if (is_builtin_role(role)) {
			throw new Error(
				`self-service eligible role "${role}" is a builtin role — builtin roles are never self-service`
			);
		}
		if (!is(RoleName, role)) {
			throw new Error(`self-service eligible role "${role}" is not a valid role name`);
		}
	}
};

export interface SelfServiceRoleActionsOptions {
	/**
	 * The roles an account may toggle on itself. Omitted, they are the roles of `roles`
	 * whose `RoleSpec.grant_paths` includes `'self_service'`.
	 *
	 * A list replaces that default, so it can widen the set as well as narrow it: an entry
	 * needn't have the `'self_service'` path. An empty list refuses every call.
	 */
	eligible_roles?: ReadonlyArray<string>;
	/**
	 * The role registry. Pass the one the offer actions gate on: a disable re-checks the
	 * caller's outgoing offers against it (`create_offer_grantor_check`), and ends an offer
	 * of a role it doesn't hold.
	 */
	roles: RoleRegistry;
	/**
	 * The offer authorization: pass the offer actions' own
	 * `RoleGrantOfferActionOptions.authorize`. Used only when `reauthorize` is omitted.
	 *
	 * @default admin_offer_authorize
	 */
	authorize?: RoleGrantOfferCreateAuthorize;
	/**
	 * The offer re-check: pass the offer actions' own
	 * `RoleGrantOfferActionOptions.reauthorize`. A disable that revokes a grant ends each
	 * pending app-role offer the caller made that this refuses (`query_revoke_role_grant`).
	 *
	 * @default authorize
	 */
	reauthorize?: RoleGrantOfferCreateAuthorize;
}

/**
 * Create the `self_service_role_set` RPC action (module doc).
 *
 * A disable also supersedes the pending offers `query_revoke_role_grant` names, each
 * audited and both its parties notified, and closes the account's connections gated on
 * the role once the revoke commits.
 *
 * @returns the `RpcAction` array to spread into an `RpcEndpointSpec`'s `actions`
 * @throws Error if `eligible_roles` names a role that isn't in `roles`, or the eligible set holds a builtin role or an invalid role name
 */
export const create_self_service_role_actions = (
	deps: RevokingActionFactoryDeps,
	options: SelfServiceRoleActionsOptions
): Array<RpcAction> => {
	const role_specs = options.roles.role_specs;
	const reauthorize = options.reauthorize ?? options.authorize ?? admin_offer_authorize;

	const eligible: ReadonlySet<string> = options.eligible_roles
		? new Set(options.eligible_roles)
		: new Set(list_roles_with_grant_path(role_specs, GRANT_PATH_SELF_SERVICE));

	validate_self_service_eligible_roles(eligible);

	if (options.eligible_roles) {
		for (const r of eligible) {
			if (!role_specs.has(r)) {
				throw new Error(
					`create_self_service_role_actions: eligible_roles entry "${
						r
					}" is not registered in roles.role_specs — typo or missing call to create_role_registry`
				);
			}
		}
	}

	const reject_if_ineligible = (role: string): void => {
		if (!eligible.has(role)) {
			throw jsonrpc_errors.forbidden('role not eligible for self-service', {
				reason: ERROR_ROLE_NOT_SELF_SERVICE_ELIGIBLE
			});
		}
	};

	const handler = async (
		input: SelfServiceRoleSetInput,
		ctx: ActionActorContext
	): Promise<SelfServiceRoleSetOutput> => {
		const auth = ctx.auth;
		reject_if_ineligible(input.role);

		// The credential was resolved before the transaction, so a delete or a
		// purge of the account can commit in between: a toggle after it would
		// write a grant (or revoke one) on the tombstone, back on an undelete,
		// or meet a purged actor's foreign key. The account row first — the
		// class order's first row, which a delete's tombstone and a purge's
		// `DELETE` write — refuses it as the dead credential it now is, or
		// makes a removal still to commit wait for the toggle. Both branches,
		// before the no-op answers: a removed account is told it is removed.
		if (!(await query_account_lock_live(ctx, auth.account.id))) {
			const refusal = unauthenticated_error();
			throw new ThrownJsonrpcError(refusal.code, refusal.message, refusal.data);
		}

		if (input.enabled) {
			// `query_create_role_grant` returns an existing grant with no flag, so look
			// first, in the grants loaded before the transaction. They can be stale: an
			// enable that waited above on another for the account lock still answers
			// `changed: true` and writes a second audit row, over the one grant.
			if (has_scoped_role(auth, input.role, null)) {
				return { ok: true, enabled: true, changed: false };
			}

			// Read under the account lock taken above, which an admin's revoke, an
			// assign, and an accept take too, so one that committed first is seen.
			// The failure row is written on the pool, so the refusal's rollback keeps it.
			if (await query_account_global_role_revoke_stands(ctx, auth.account.id, input.role)) {
				await deps.audit.emit(ctx, {
					event_type: 'role_grant_create',
					outcome: 'failure',
					actor_id: auth.actor.id,
					account_id: auth.account.id,
					target_account_id: auth.account.id,
					target_actor_id: auth.actor.id,
					ip: ctx.client_ip,
					metadata: role_grant_audit_metadata(
						{ role: input.role, scope_kind: null, scope_id: null },
						{ self_service: true, reason: ERROR_ROLE_SELF_SERVICE_REVOKED }
					)
				});
				throw jsonrpc_errors.forbidden('role was revoked by an admin', {
					reason: ERROR_ROLE_SELF_SERVICE_REVOKED
				});
			}

			const role_grant = await query_create_role_grant(ctx, {
				actor_id: auth.actor.id,
				role: input.role,
				scope_id: null,
				expires_at: null,
				granted_by: auth.actor.id
			});

			// both target columns name the grantee, the event's subject, though here it is
			// the grantor too (`AuditLogEvent`)
			await deps.audit.emit(ctx, {
				event_type: 'role_grant_create',
				actor_id: auth.actor.id,
				account_id: auth.account.id,
				target_account_id: auth.account.id,
				target_actor_id: auth.actor.id,
				ip: ctx.client_ip,
				metadata: role_grant_audit_metadata(
					// self-service grants are global
					{ role: role_grant.role, role_grant_id: role_grant.id, scope_kind: null, scope_id: null },
					{ self_service: true }
				)
			});

			return { ok: true, enabled: true, changed: true };
		}

		// From the grants loaded before the transaction, so a grant another enable
		// made since is missed: the answer is `changed: false` and that grant stays.
		const target = auth.role_grants.find((p) => p.role === input.role && p.scope_id === null);
		if (!target) {
			return { ok: true, enabled: false, changed: false };
		}

		const result = await query_revoke_role_grant(
			ctx,
			create_offer_grantor_check(ctx, { reauthorize, roles: options.roles, log: deps.log }),
			target.id,
			auth.actor.id,
			auth.actor.id
		);
		if (!result) {
			// Raced with another revoker — treat as already revoked.
			return { ok: true, enabled: false, changed: false };
		}
		// Close the caller's connections gated on the role once the revoke has
		// committed, not through the audit row's announcement below — the
		// admin revoke's rule (`role_grant_offer_actions.ts`). The grant is
		// global, the only kind this surface toggles.
		queue_connection_close(ctx, deps.connection_closer, {
			kind: 'role',
			account_id: auth.account.id,
			role: result.role
		});

		// both target columns set, as on the enable
		await deps.audit.emit(ctx, {
			event_type: 'role_grant_revoke',
			actor_id: auth.actor.id,
			account_id: auth.account.id,
			target_account_id: auth.account.id,
			target_actor_id: auth.actor.id,
			ip: ctx.client_ip,
			metadata: role_grant_audit_metadata(
				{
					role: result.role,
					role_grant_id: result.id,
					scope_kind: result.scope_kind,
					scope_id: result.scope_id
				},
				{ self_service: true }
			)
		});
		await emit_supersede_audits(
			ctx,
			deps.audit,
			result.superseded_offers,
			'role_grant_revoked',
			result.id
		);
		// The caller is a party of each ended offer and its answer lists none, so
		// this is how its other connections learn of them.
		const revoked_grant: SupersedeCause = { kind: 'id', id: result.id };
		queue_supersede_notifications(ctx, result.superseded_offers, 'role_grant_revoked', {
			grantor: revoked_grant,
			recipient: revoked_grant
		});

		return { ok: true, enabled: false, changed: true };
	};

	return [rpc_action(self_service_role_set_action_spec, handler)];
};
