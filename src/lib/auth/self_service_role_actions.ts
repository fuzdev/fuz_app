/**
 * Unified self-service role toggle RPC action.
 *
 * One static `request_response` action — `self_service_role_set` — that
 * takes `{role, enabled}` and toggles a global role_grant on the caller for an
 * allowlisted role. Idempotent in both directions: re-enabling an
 * already-held role returns `changed: false`; disabling a role the caller
 * doesn't hold returns `changed: false`.
 *
 * Eligibility is derived by default from `RoleSpec.grant_paths` —
 * every role whose `grant_paths` includes `'self_service'`
 * (`GRANT_PATH_SELF_SERVICE`) is eligible. The factory accepts an
 * optional `eligible_roles` override (validated against the supplied
 * `roles.role_specs` at factory time so typos surface at startup
 * instead of at first call) for deployments that want to lock the
 * surface down further than the role spec declares. Roles outside
 * the eligible set are rejected with `forbidden` + reason
 * `role_not_self_service_eligible`.
 *
 * **An admin's revoke sticks.** Enabling a role refuses 403
 * `role_self_service_revoked` while an admin's revoke of the account's global
 * grant of it stands — no admin has granted it since
 * (`query_account_global_role_revoke_stands`). An expiry or the account's own
 * disable never sticks; an admin's `role_grant_assign` or an accepted admin
 * offer clears it. Each refusal writes a `role_grant_create` failure row
 * (`self_service: true`, the wire `reason`); the action's account rate limit
 * bounds them.
 *
 * Audit metadata carries `self_service: true` so admin reviewers can
 * distinguish self-toggled role_grants from admin grants/offers. The
 * `role_grant_create` / `role_grant_revoke` metadata schemas declare
 * `self_service: optional(boolean)` explicitly, so the field is
 * part of the documented schema surface and is round-trip-validated by
 * `query_audit_log`.
 *
 * Static method name — `role` lives in the input, not the method name —
 * so the spec is codegen-compatible (`satisfies RequestResponseActionSpec`)
 * and the surface stays constant as consumers add eligible roles. Mirrors
 * the existing `role_grant_offer_create({role})` precedent rather than
 * generating per-role methods.
 *
 * Specs and schemas live in `auth/self_service_role_action_specs.ts` so
 * client-side codegen can import the surface without dragging in the
 * query layer.
 *
 * @module
 */

import { is } from '@fuzdev/fuz_schema/schema.ts';

import { rpc_action, type ActionActorContext, type RpcAction } from '../actions/action_types.ts';
import { queue_connection_close } from '../actions/connection_closer.ts';
import { jsonrpc_errors } from '../http/jsonrpc_errors.ts';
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
import { ERROR_AUTHENTICATION_REQUIRED } from '../http/error_schemas.ts';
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
 * Validate a deployment's self-service eligible-role set at construction.
 *
 * Refuses a builtin role (`admin` / `keeper`) — self-toggling one would hand
 * any account instance-wide authority, so no eligible set may name it — and a
 * name outside the `RoleName` grammar. The same fail-loud-at-boot shape as
 * `create_role_registry`, which refuses a builtin name where only app roles
 * belong. Twin of the Rust `validate_self_service_eligible_roles`.
 *
 * @param roles - the eligible role names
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

/** Options for `create_self_service_role_actions`. */
export interface SelfServiceRoleActionsOptions {
	/**
	 * Optional override allowlist of role strings eligible for
	 * self-service. When omitted, eligibility is derived from
	 * `roles.role_specs` by selecting every role whose
	 * `RoleSpec.grant_paths` includes `'self_service'`. Pass an empty
	 * array to lock the surface down (every call comes back as
	 * `forbidden` with reason `role_not_self_service_eligible`).
	 *
	 * Every entry is checked against `roles.role_specs` at factory time so
	 * typos throw at startup, and so does one with a
	 * `RoleSpec.scope_authority` (a self-service grant is global).
	 */
	eligible_roles?: ReadonlyArray<string>;
	/**
	 * The role registry — the one the offer actions gate on. Drives default
	 * eligibility derivation from `RoleSpec.grant_paths`, validates the
	 * `eligible_roles` override, and is what a disable's re-check of the
	 * caller's outgoing offers reads (`create_offer_grantor_check`), so it is
	 * required: a registry left out would re-check those offers against the
	 * builtins alone and end every app-role offer.
	 */
	roles: RoleRegistry;
	/**
	 * The mounting's offer authorization — `RoleGrantOfferActionOptions.authorize`,
	 * the same callback. A disable revokes a grant, and every revoke re-checks
	 * the caller's outgoing pending offers (`create_offer_grantor_check`), so
	 * this mount needs the policy the offer actions run. Defaults to
	 * `admin_offer_authorize`.
	 */
	authorize?: RoleGrantOfferCreateAuthorize;
	/**
	 * The mounting's offer re-check — `RoleGrantOfferActionOptions.reauthorize`,
	 * the same callback. Defaults to `authorize`.
	 */
	reauthorize?: RoleGrantOfferCreateAuthorize;
}

/**
 * Build the unified self-service role toggle RPC action.
 *
 * @param deps - `RevokingActionFactoryDeps` (`log`, `audit`,
 *   `connection_closer`); `audit.emit` writes a success row in the request
 *   transaction and a failure row via the captured pool, and a disable closes the caller's connections gated on the role
 *   through `connection_closer`.
 * @param options - the role registry, an optional eligible-role override, and the offer policy the disable's re-check runs
 * @returns the `RpcAction` array to spread into a `create_rpc_endpoint` call
 * @throws Error at factory time if any `eligible_roles` entry is missing from `options.roles.role_specs`
 * @throws Error at factory time if the eligible set names a builtin role or an invalid role name
 * @throws Error at factory time if any `eligible_roles` entry declares a `scope_authority`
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
			// a self-service grant is global, which a scope authority never is
			// (`create_role_registry` refuses the `self_service` path for one)
			if (role_specs.get(r)?.scope_authority !== undefined) {
				throw new Error(
					`create_self_service_role_actions: eligible_roles entry "${r}" declares scope_authority, whose grants are scoped-only — self-service grants are global`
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
			throw jsonrpc_errors.unauthenticated('unauthenticated', {
				reason: ERROR_AUTHENTICATION_REQUIRED
			});
		}

		if (input.enabled) {
			// Pre-check for idempotent re-grant. `query_create_role_grant` is itself
			// idempotent (returns the existing role_grant instead of inserting), but
			// it doesn't signal "already existed" vs "newly inserted" — so we
			// peek first. Reads from the in-memory `auth.role_grants` snapshot
			// (no DB roundtrip). The TOCTOU window is benign for self-service:
			// two concurrent grants both observe "no role_grant", both call
			// `query_create_role_grant`, and one collapses onto the other inside the
			// query's `ON CONFLICT DO NOTHING`. Worst case both responses report
			// `changed: true`; the DB still ends up with exactly one role_grant.
			if (has_scoped_role(auth, input.role, null)) {
				return { ok: true, enabled: true, changed: false };
			}

			// An admin's revoke sticks: what an admin took away, the toggle doesn't
			// hand back until an admin grants it again. Read under the account row
			// the lock above holds, which every writer that ends or re-confers the
			// account's grants takes too, so a revoke that committed first is seen.
			// The refusal is audited like an offer refusal — a pool-written failure
			// row the refusal never waits on.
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

			// `role_grant_create` is the canonical actor-bound-subject event —
			// populate both target columns even on self-service so the
			// "always populated for role_grant_create" rule holds uniformly
			// regardless of who initiated the grant. On self-service the
			// grantor and grantee are the same identity; admin direct-grant
			// (separate code path) populates the same columns with the
			// grantee actor.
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

		// Find an active global role_grant for this (actor, role) in the in-memory
		// `auth.role_grants` snapshot. No DB roundtrip — same correctness-equivalent
		// pattern as `has_scoped_role` above (race window is between predicate
		// and `query_revoke_role_grant`'s actual UPDATE, not between predicate and
		// middleware load). The snapshot is active-only at load, as on the Rust
		// twin, so presence here means "held at the load".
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

		// Same actor-bound rule as the grant branch — `role_grant_revoke`
		// always populates both target columns even on self-service so
		// forensic queries that filter on `target_actor_id IS NOT NULL`
		// don't silently miss self-toggled role_grants.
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
		// Supersede cascade — the revoke ended the caller's pending offers of the
		// role (only a role both offerable and self-service-eligible has any) and
		// each offer the caller's actor made that its remaining grants no longer
		// authorize, as the admin revoke ends them (`query_revoke_role_grant`). Each gets its forensic row
		// like the admin revoke's, and both parties of each are told: the caller
		// is one party of every offer, but its answer lists none, so its other
		// connections learn of them here.
		await emit_supersede_audits(
			ctx,
			deps.audit,
			result.superseded_offers,
			'role_grant_revoked',
			result.id
		);
		const revoked_grant: SupersedeCause = { kind: 'id', id: result.id };
		queue_supersede_notifications(ctx, result.superseded_offers, 'role_grant_revoked', {
			grantor: revoked_grant,
			recipient: revoked_grant
		});

		return { ok: true, enabled: false, changed: true };
	};

	return [rpc_action(self_service_role_set_action_spec, handler)];
};
