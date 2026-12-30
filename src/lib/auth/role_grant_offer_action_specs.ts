/**
 * Role grant offer RPC action specs — declarative contract for the
 * consentful-role-grants surface (offer lifecycle + admin revoke + the
 * immediate admin-only `role_grant_assign`).
 *
 * Handlers live in `auth/role_grant_offer_actions.ts`.
 *
 * Authorization enforcement: offer-lifecycle specs declare account+actor
 * required (no roles) and rely on `query_*` IDOR guards or in-handler
 * policy checks (e.g. `role_grant_offer_find`/`_history` elevate to admin only
 * when inspecting another account — an input-dependent check that can't be
 * expressed at the spec level). `role_grant_revoke` and `role_grant_assign` add
 * `roles: ['admin']`, so the RPC dispatcher
 * (`check_action_auth_post_authorization`) refuses a non-admin caller before
 * the handler runs.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	check,
	integer,
	literal,
	max_value,
	message,
	min_value,
	nullable,
	number,
	object,
	optional,
	pipe,
	with_default_fn,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import { ActingActor, Uuid, bounded_string } from '../primitive_schemas.ts';
import type {} from '../id_access.ts';
import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import {
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_INSUFFICIENT_PERMISSIONS,
	ERROR_LIMIT_INVALID,
	ERROR_OFFSET_INVALID,
	ERROR_ROLE_GRANT_NOT_FOUND,
	ERROR_ROLE_NOT_WEB_GRANTABLE
} from '../http/error_schemas.ts';
import { NAME_LENGTH_MAX } from './name_schema.ts';
import { ROLE_ADMIN, RoleName } from './role_schema.ts';
import { ScopeKindName } from './scope_kind_schema.ts';
import {
	ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX,
	RoleGrantOfferJson
} from './role_grant_offer_schema.ts';
import { ROLE_GRANT_REVOKED_REASON_LENGTH_MAX } from './account_schema.ts';

/** Error reason — the offer is to the caller's own account, whichever of its actors it names. */
export const ERROR_ROLE_GRANT_OFFER_SELF_TARGET = 'role_grant_offer_self_target' as const;
/**
 * Error reason — the offer is no longer pending: accepted, declined, retracted,
 * or superseded. An accept replayed by the actor that accepted answers the
 * grant instead, while that grant stands.
 */
export const ERROR_ROLE_GRANT_OFFER_TERMINAL = 'role_grant_offer_terminal' as const;
/** Error reason — a pending offer's `expires_at` has passed, on accept and decline. A retract still succeeds. */
export const ERROR_ROLE_GRANT_OFFER_EXPIRED = 'role_grant_offer_expired' as const;
/**
 * Error reason — the offer doesn't exist, or isn't the caller's: made to
 * another account on accept and decline, made by another actor on retract
 * (404-over-403 IDOR mask).
 */
export const ERROR_ROLE_GRANT_OFFER_NOT_FOUND = 'role_grant_offer_not_found' as const;
/**
 * Error reason — the offered role's `RoleSpec.grant_paths` doesn't include
 * `'admin'`, so nobody may offer it. Also what accepting a pending `keeper`
 * offer answers.
 */
export const ERROR_ROLE_GRANT_OFFER_ROLE_NOT_GRANTABLE =
	'role_grant_offer_role_not_grantable' as const;
/**
 * Error reason — `role_grant_offer_create` or `role_grant_assign` was refused
 * by the `authorize` callback, whose default requires a **global** `admin`
 * grant (`admin_offer_authorize`), or a caller without one offered a builtin
 * role. On `role_grant_offer_accept`, the offer's grantor can no longer confer
 * it.
 */
export const ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED = 'role_grant_offer_not_authorized' as const;
/** Error reason — actor-targeted offer was accepted or declined by an actor other than `to_actor_id`. */
export const ERROR_ROLE_GRANT_OFFER_ACTOR_MISMATCH = 'role_grant_offer_actor_mismatch' as const;
/**
 * Error reason — the `to_actor_id` given to `role_grant_offer_create` or
 * `role_grant_assign` is no active actor of `to_account_id`: missing, deleted,
 * or another account's, or the account itself is missing or deleted. Without a
 * `to_actor_id`, an account that is missing, deleted, or has no active actor
 * answers a `not_found` with no reason.
 */
export const ERROR_ROLE_GRANT_OFFER_ACTOR_ACCOUNT_MISMATCH =
	'role_grant_offer_actor_account_mismatch' as const;
/**
 * Error reason — a grant path was asked to bind `admin` to a scope (builtin
 * roles are global-only, see `is_builtin_role`). Refused by `role_grant_assign`,
 * `role_grant_offer_create`, and `role_grant_offer_accept`. A `keeper` grant,
 * scoped or not, is refused as not grantable instead.
 */
export const ERROR_ROLE_GRANT_BUILTIN_SCOPED = 'role_grant_builtin_scoped' as const;
/**
 * Error reason — a grant input names a scope kind its role doesn't apply at:
 * one no registry declares, or one the role's
 * `RoleSpec.applicable_scope_kinds` doesn't list (any kind, for a global-only
 * role). An
 * `invalid_params` (400), refused before any read by `role_grant_offer_create`
 * and `role_grant_assign` (`grant_scope_kind_applies`); a pending offer that
 * no longer passes refuses at accept as its grantor no longer authorizing it.
 * Twin of the Rust `ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE`.
 */
export const ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE =
	'role_grant_scope_kind_not_applicable' as const;
/**
 * Error reason — a scoped grant's scope doesn't exist: its kind's
 * `ScopeKindMeta.exists` answered `false` (`grant_scope_exists`). A
 * `not_found` (404) on `role_grant_offer_create` and `role_grant_assign`, after
 * the caller's `authorize` admitted the grant, and on `role_grant_offer_accept`
 * for a pending offer whose scope is gone (the offer stays pending). Twin of
 * the Rust `ERROR_ROLE_GRANT_SCOPE_NOT_FOUND`.
 */
export const ERROR_ROLE_GRANT_SCOPE_NOT_FOUND = 'role_grant_scope_not_found' as const;
/**
 * Error reason — `role_grant_revoke` targeted the **keeper** account's global
 * `admin` grant. A **403**: the keeper would then depend on another admin to
 * grant it back. Twin of the Rust `ERROR_CANNOT_REVOKE_KEEPER_ADMIN`.
 */
export const ERROR_CANNOT_REVOKE_KEEPER_ADMIN = 'cannot_revoke_keeper_admin' as const;
/**
 * Error reason — `role_grant_revoke` targeted a global `admin` grant whose
 * revoke would leave no active admin account. A **403**, counted as
 * `account_delete`'s last-admin guard counts (active accounts, active actors),
 * less the grant being revoked, under the same row locks. Twin of the Rust
 * `ERROR_CANNOT_REVOKE_LAST_ADMIN`.
 */
export const ERROR_CANNOT_REVOKE_LAST_ADMIN = 'cannot_revoke_last_admin' as const;

/**
 * Whether a grant input's `scope_kind` + `scope_id` are paired — both absent
 * (a global grant) or both present (a scoped one), the
 * `role_grant_scope_kind_paired` / `role_grant_offer_scope_kind_paired`
 * CHECKs. The grant inputs end in a `check` of it so a half-scoped call is a
 * `-32602` rather than a constraint-violation 500.
 *
 * @param input - the grant input's scope pair
 * @returns `true` when both are set or both are absent
 */
export const is_grant_scope_paired = (input: {
	scope_kind?: string | null;
	scope_id?: string | null;
}): boolean => (input.scope_kind == null) === (input.scope_id == null);

/**
 * The message a half-scoped grant input fails with — the grant inputs' check,
 * and the UI's pre-RPC guard.
 */
export const GRANT_SCOPE_PAIRED_MESSAGE =
	"'scope_kind' and 'scope_id' must be given together (both for a scoped grant, neither for a global one)";

/**
 * The `scope_kind` field both grant inputs share, paired with `scope_id`. A
 * `ScopeKindName`, so off the grammar is refused at validation: the
 * index-side `'GLOBAL'` token among it, which with the all-zeros uuid would
 * otherwise equal a global grant's key in the partial unique indexes.
 */
const GrantScopeKind = meta(optional(nullable(ScopeKindName)), {
	description: `Machine-readable kind tag for \`scope_id\` — paired-null with \`scope_id\` (both null for global, both non-null for scoped). Required iff \`scope_id\` is set. A scope-kind name: runs of lowercase letters (a-z) joined by single underscores, at most ${NAME_LENGTH_MAX} characters.`
});

/**
 * The step a grant input ends in, after its object: a half-scoped input fails
 * it with `GRANT_SCOPE_PAIRED_MESSAGE`, as a `check` issue on the input. It
 * runs only on an input whose fields all passed.
 */
const GrantScopePaired = message(check(is_grant_scope_paired), GRANT_SCOPE_PAIRED_MESSAGE);

// -- Input/output schemas ---------------------------------------------------

/**
 * Input for `role_grant_offer_create`.
 *
 * Without `to_actor_id`, any actor on `to_account_id` may accept or decline.
 * With it, only that actor may, and another actor of the account is refused
 * with `role_grant_offer_actor_mismatch`. Naming one carries a disclosure: a
 * successful offer tells the grantor that the actor belongs to that account,
 * the link `actor_lookup` and `actor_search` hide.
 */
export const RoleGrantOfferCreateInput = pipe(
	object({
		to_account_id: meta(Uuid, {
			id_access: { kind: 'target' },
			description: 'Account id of the recipient.'
		}),
		to_actor_id: meta(optional(nullable(Uuid)), {
			id_access: { kind: 'bound', to: 'to_account_id' },
			description:
				'Optional actor-grain target on the recipient account. When set, only this actor may accept and the audit envelope carries it on offer-shape events. Must belong to `to_account_id`.'
		}),
		role: meta(RoleName, { description: 'Role being offered.' }),
		scope_kind: GrantScopeKind,
		scope_id: meta(optional(nullable(Uuid)), {
			id_access: { kind: 'delegated' },
			description: 'Scope id for resource-scoped grants (e.g. classroom id). `null` for global.'
		}),
		message: meta(
			optional(nullable(bounded_string({ max: ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX }))),
			{
				description: 'Optional free-form note from the grantor.'
			}
		),
		acting: ActingActor
	}),
	GrantScopePaired
);
export type RoleGrantOfferCreateInput = Infer<typeof RoleGrantOfferCreateInput>;

export const RoleGrantOfferAcceptInput = object({
	offer_id: meta(Uuid, {
		id_access: { kind: 'own', grain: 'account' },
		description: 'The offer to accept.'
	}),
	acting: ActingActor
});
export type RoleGrantOfferAcceptInput = Infer<typeof RoleGrantOfferAcceptInput>;

export const RoleGrantOfferDeclineInput = object({
	offer_id: meta(Uuid, {
		id_access: { kind: 'own', grain: 'account' },
		description: 'The offer to decline.'
	}),
	reason: meta(optional(nullable(bounded_string({ max: ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX }))), {
		description: 'Optional free-form reason given on decline.'
	}),
	acting: ActingActor
});
export type RoleGrantOfferDeclineInput = Infer<typeof RoleGrantOfferDeclineInput>;

export const RoleGrantOfferRetractInput = object({
	offer_id: meta(Uuid, {
		id_access: { kind: 'own', grain: 'actor' },
		description: 'The offer to retract.'
	}),
	acting: ActingActor
});
export type RoleGrantOfferRetractInput = Infer<typeof RoleGrantOfferRetractInput>;

/** Input for `role_grant_offer_find`. An omitted input reads as a fresh `{}`. */
export const RoleGrantOfferFindInput = with_default_fn(
	object({
		account_id: meta(optional(nullable(Uuid)), {
			id_access: { kind: 'self_or_admin' },
			description: 'Admin-only — list offers for another account. Defaults to the caller.'
		}),
		acting: ActingActor
	}),
	() => ({})
);
export type RoleGrantOfferFindInput = Infer<typeof RoleGrantOfferFindInput>;

/**
 * Input for `role_grant_revoke`. The grant must be `actor_id`'s and not yet
 * revoked, or the call answers `role_grant_not_found`. It takes the actor and not the account
 * because grants are actor-scoped and an account may have several actors.
 */
export const RoleGrantRevokeInput = object({
	actor_id: meta(Uuid, {
		id_access: { kind: 'admin', gate: 'role' },
		description: 'Actor whose role_grant to revoke.'
	}),
	role_grant_id: meta(Uuid, {
		id_access: { kind: 'admin', gate: 'role' },
		description: 'The role_grant to revoke.'
	}),
	reason: meta(optional(nullable(bounded_string({ max: ROLE_GRANT_REVOKED_REASON_LENGTH_MAX }))), {
		description:
			'Optional free-form reason; stamped on `role_grant.revoked_reason` and surfaced on the revokee WS notification.'
	}),
	acting: ActingActor
});
export type RoleGrantRevokeInput = Infer<typeof RoleGrantRevokeInput>;

/** Max `role_grant_offer_history` page size. */
export const ROLE_GRANT_OFFER_HISTORY_LIMIT_MAX = 500;

/** Input for `role_grant_offer_history`. An omitted input reads as a fresh `{}`. */
export const RoleGrantOfferHistoryInput = with_default_fn(
	object({
		account_id: meta(optional(nullable(Uuid)), {
			id_access: { kind: 'self_or_admin' },
			description: 'Admin-only — history for another account. Defaults to the caller.'
		}),
		limit: meta(
			optional(
				nullable(pipe(number, integer, min_value(1), max_value(ROLE_GRANT_OFFER_HISTORY_LIMIT_MAX)))
			),
			{ description: 'Max rows to return (default 100).', invalid_reason: ERROR_LIMIT_INVALID }
		),
		offset: meta(
			optional(nullable(pipe(number, integer, min_value(0), max_value(Number.MAX_SAFE_INTEGER)))),
			{ description: 'Pagination offset (default 0).', invalid_reason: ERROR_OFFSET_INVALID }
		),
		acting: ActingActor
	}),
	() => ({})
);
export type RoleGrantOfferHistoryInput = Infer<typeof RoleGrantOfferHistoryInput>;

/**
 * Output for `role_grant_offer_create`: a new offer, or the pending one the
 * calling actor already made to the account for the role and scope, updated in
 * place with a fresh expiry and this call's message and target actor. Omitting
 * either clears it.
 */
export const RoleGrantOfferCreateOutput = object({
	offer: RoleGrantOfferJson
});
export type RoleGrantOfferCreateOutput = Infer<typeof RoleGrantOfferCreateOutput>;

/**
 * Output for `role_grant_offer_accept`. While the grant stands, an accept
 * replayed by the actor that accepted answers the same `role_grant_id`, with
 * `superseded_offer_ids` empty whatever the first answer listed.
 */
export const RoleGrantOfferAcceptOutput = object({
	role_grant_id: Uuid,
	offer: RoleGrantOfferJson,
	superseded_offer_ids: array(Uuid)
});
export type RoleGrantOfferAcceptOutput = Infer<typeof RoleGrantOfferAcceptOutput>;

export const RoleGrantOfferDeclineOutput = object({ offer: RoleGrantOfferJson });
export type RoleGrantOfferDeclineOutput = Infer<typeof RoleGrantOfferDeclineOutput>;

export const RoleGrantOfferRetractOutput = object({ offer: RoleGrantOfferJson });
export type RoleGrantOfferRetractOutput = Infer<typeof RoleGrantOfferRetractOutput>;

/**
 * Output for `role_grant_offer_find`: the pending, unexpired offers made to
 * the account, not those it made, soonest expiry first.
 */
export const RoleGrantOfferFindOutput = object({ offers: array(RoleGrantOfferJson) });
export type RoleGrantOfferFindOutput = Infer<typeof RoleGrantOfferFindOutput>;

export const RoleGrantOfferHistoryOutput = object({ offers: array(RoleGrantOfferJson) });
export type RoleGrantOfferHistoryOutput = Infer<typeof RoleGrantOfferHistoryOutput>;

export const RoleGrantRevokeOutput = object({
	ok: literal(true),
	revoked: literal(true),
	/**
	 * How many unclaimed invites of the target actor's the revoke deleted. Present when the
	 * grant was a global `admin`.
	 */
	invites_deleted: optional(pipe(number, integer, min_value(0)))
});
export type RoleGrantRevokeOutput = Infer<typeof RoleGrantRevokeOutput>;

/**
 * Input for `role_grant_assign`, the consent-free sibling of
 * `role_grant_offer_create`: the grant lands at once, with no offer to accept
 * and so no `message`.
 */
export const RoleGrantAssignInput = pipe(
	object({
		to_account_id: meta(Uuid, {
			id_access: { kind: 'admin', gate: 'role' },
			description: 'Account id of the grantee.'
		}),
		to_actor_id: meta(optional(nullable(Uuid)), {
			id_access: { kind: 'admin', gate: 'role' },
			description:
				"Optional actor-grain target on the grantee account. When set, must belong to `to_account_id`. Omit to resolve the account's sole active actor — a multi-actor account must name one."
		}),
		role: meta(RoleName, {
			description: "Role to assign. Must be admin-grantable (its `grant_paths` includes `'admin'`)."
		}),
		scope_kind: GrantScopeKind,
		scope_id: meta(optional(nullable(Uuid)), {
			id_access: { kind: 'delegated' },
			description:
				'Scope id for resource-scoped grants. `null` for a global role_grant. Builtin roles are global-only.'
		}),
		acting: ActingActor
	}),
	GrantScopePaired
);
export type RoleGrantAssignInput = Infer<typeof RoleGrantAssignInput>;

export const RoleGrantAssignOutput = object({
	ok: literal(true),
	role_grant_id: Uuid
});
export type RoleGrantAssignOutput = Infer<typeof RoleGrantAssignOutput>;

// -- Action specs -----------------------------------------------------------

/**
 * `rate_limit: 'account'` throttles offer spam. It also bounds how fast a caller
 * allowed to offer can try ids to learn which accounts exist and whose an actor
 * is.
 *
 * `credential_types: ['session']`, so a leaked API token can't offer a role to
 * an account its holder controls, where the grant would outlive the token
 * (`docs/security.md` §Credential-channel gating). A script confers with
 * `role_grant_assign`, which admits an admin's API token.
 */
export const role_grant_offer_create_action_spec = {
	method: 'role_grant_offer_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: RoleGrantOfferCreateInput,
	output: RoleGrantOfferCreateOutput,
	async: true,
	description:
		"Offer a role_grant to another account. Admin-only by default (a consumer authorize callback may widen it for app roles); role's `grant_paths` must include `'admin'`. A builtin role is global-only and offered only by a global admin, whatever the callback says. A scoped offer's kind must be one the role applies at, and its scope must exist.",
	error_reasons: [
		ERROR_ROLE_GRANT_OFFER_SELF_TARGET,
		ERROR_ROLE_GRANT_OFFER_ROLE_NOT_GRANTABLE,
		ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED,
		ERROR_ROLE_GRANT_OFFER_ACTOR_ACCOUNT_MISMATCH,
		ERROR_ROLE_GRANT_BUILTIN_SCOPED,
		ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE,
		ERROR_ROLE_GRANT_SCOPE_NOT_FOUND,
		ERROR_AUTHENTICATION_REQUIRED
	],
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * `rate_limit: 'account'`: a replay of an accepted offer succeeds without
 * minting anything, so the account bucket is what bounds a loop of them.
 *
 * `credential_types: ['session']`, so a leaked API token can't accept a pending
 * offer, whose grant would outlive the token (`docs/security.md`
 * §Credential-channel gating). Decline and retract stay ungated: they end a
 * pending offer and confer nothing.
 */
export const role_grant_offer_accept_action_spec = {
	method: 'role_grant_offer_accept',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: RoleGrantOfferAcceptInput,
	output: RoleGrantOfferAcceptOutput,
	async: true,
	description:
		'Accept an offer. Atomically marks the offer accepted, inserts the role_grant, and supersedes sibling pending offers for the same (account, role, scope). A builtin-role offer is refused (and stays pending) when it is `keeper`, scoped, or its grantor no longer holds a global admin; any offer is refused (and stays pending) when its grantor can no longer confer it or its scope no longer exists.',
	error_reasons: [
		ERROR_ROLE_GRANT_OFFER_NOT_FOUND,
		ERROR_ROLE_GRANT_OFFER_TERMINAL,
		ERROR_ROLE_GRANT_OFFER_EXPIRED,
		ERROR_ROLE_GRANT_OFFER_ACTOR_MISMATCH,
		ERROR_ROLE_GRANT_OFFER_ROLE_NOT_GRANTABLE,
		ERROR_ROLE_GRANT_BUILTIN_SCOPED,
		ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED,
		ERROR_ROLE_GRANT_SCOPE_NOT_FOUND,
		ERROR_AUTHENTICATION_REQUIRED
	],
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const role_grant_offer_decline_action_spec = {
	method: 'role_grant_offer_decline',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: RoleGrantOfferDeclineInput,
	output: RoleGrantOfferDeclineOutput,
	async: true,
	description: 'Decline an offer. Recipient-only.',
	error_reasons: [
		ERROR_ROLE_GRANT_OFFER_NOT_FOUND,
		ERROR_ROLE_GRANT_OFFER_TERMINAL,
		ERROR_ROLE_GRANT_OFFER_EXPIRED,
		ERROR_ROLE_GRANT_OFFER_ACTOR_MISMATCH
	],
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const role_grant_offer_retract_action_spec = {
	method: 'role_grant_offer_retract',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: RoleGrantOfferRetractInput,
	output: RoleGrantOfferRetractOutput,
	async: true,
	description: 'Retract an offer. Grantor-only, pre-decision.',
	error_reasons: [ERROR_ROLE_GRANT_OFFER_NOT_FOUND, ERROR_ROLE_GRANT_OFFER_TERMINAL],
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

export const role_grant_offer_find_action_spec = {
	method: 'role_grant_offer_find',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: RoleGrantOfferFindInput,
	output: RoleGrantOfferFindOutput,
	async: true,
	description:
		'List pending, non-expired offers for the caller. Admins may pass `account_id` to inspect another account.'
} satisfies RequestResponseActionSpec;

export const role_grant_offer_history_action_spec = {
	method: 'role_grant_offer_history',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: RoleGrantOfferHistoryInput,
	output: RoleGrantOfferHistoryOutput,
	async: true,
	description:
		'List every offer involving the caller (either direction), including terminal rows, newest first. Admins may pass `account_id` to inspect another account.'
} satisfies RequestResponseActionSpec;

/**
 * `rate_limit: 'account'` keeps one admin script from churning role_grants in a
 * loop and burying unrelated activity in the audit log.
 */
export const role_grant_revoke_action_spec = {
	method: 'role_grant_revoke',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: true,
	input: RoleGrantRevokeInput,
	output: RoleGrantRevokeOutput,
	async: true,
	description:
		"Revoke an active role_grant on a target actor. Admin-only. Refuses the keeper account's global admin grant and the last active admin's. Supersedes any pending offers for the same (account, role, scope), and each pending offer the target actor made that its remaining grants no longer authorize. Revoking a global admin grant also deletes the target actor's unclaimed invites. An admin revoke of a global grant also revokes the actor's grants of every role declared revoked with its role. Fires role_grant_revoke + role_grant_offer_supersede notifications.",
	error_reasons: [
		ERROR_ROLE_GRANT_NOT_FOUND,
		ERROR_ROLE_NOT_WEB_GRANTABLE,
		ERROR_CANNOT_REVOKE_KEEPER_ADMIN,
		ERROR_CANNOT_REVOKE_LAST_ADMIN
	],
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/** `rate_limit: 'account'` for the reason `role_grant_revoke_action_spec` has it. */
export const role_grant_assign_action_spec = {
	method: 'role_grant_assign',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: true,
	input: RoleGrantAssignInput,
	output: RoleGrantAssignOutput,
	async: true,
	description:
		"Immediately assign a role_grant to a target account — global-admin-only, no consent step (the capability-unlock UX). The role's `grant_paths` must include `'admin'`, and the consumer's offer `authorize` callback must admit it; `scope_kind` + `scope_id` are paired, the kind must be one the role applies at, the scope must exist, and a builtin role is global-only. Idempotent: re-assigning an active grant returns it. Emits a role_grant_create audit event.",
	error_reasons: [
		ERROR_INSUFFICIENT_PERMISSIONS,
		ERROR_ROLE_NOT_WEB_GRANTABLE,
		ERROR_ROLE_GRANT_BUILTIN_SCOPED,
		ERROR_ROLE_GRANT_SCOPE_KIND_NOT_APPLICABLE,
		ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED,
		ERROR_ROLE_GRANT_SCOPE_NOT_FOUND,
		ERROR_ROLE_GRANT_OFFER_ACTOR_ACCOUNT_MISMATCH,
		ERROR_AUTHENTICATION_REQUIRED
	],
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * All role-grant-offer action specs — a codegen-ready registry. Consumers spread
 * this into their own action-spec array to include offer lifecycle + revoke +
 * assign methods in a typed client surface.
 */
export const all_role_grant_offer_action_specs: Array<RequestResponseActionSpec> = [
	role_grant_offer_create_action_spec,
	role_grant_offer_accept_action_spec,
	role_grant_offer_decline_action_spec,
	role_grant_offer_retract_action_spec,
	role_grant_offer_find_action_spec,
	role_grant_offer_history_action_spec,
	role_grant_revoke_action_spec,
	role_grant_assign_action_spec
];
