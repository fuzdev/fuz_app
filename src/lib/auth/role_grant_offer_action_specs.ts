/**
 * Role grant offer RPC action specs — declarative contract for the
 * consentful-role-grants surface (offer lifecycle + admin revoke + the
 * immediate admin-only `role_grant_assign`).
 *
 * Import this module for the specs, Input/Output schemas (`@fuzdev/fuz_schema`
 * schemas), `ERROR_ROLE_GRANT_OFFER_*` reason constants, and the
 * `all_role_grant_offer_action_specs` registry. Handlers live in
 * `auth/role_grant_offer_actions.ts`.
 *
 * Authorization enforcement: offer-lifecycle specs declare account+actor
 * required (no roles) and rely on `query_*` IDOR guards or in-handler
 * policy checks (e.g. `role_grant_offer_list`/`_history` elevate to admin only
 * when inspecting another account — an input-dependent check that can't be
 * expressed at the spec level). `role_grant_revoke` and `role_grant_assign` add
 * `roles: ['admin']` —
 * the RPC dispatcher's per-spec post-authorization auth gate
 * (`check_action_auth_post_authorization`) rejects non-admin callers before
 * the handler runs even though the endpoint hosts non-admin methods
 * alongside.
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
import { RoleName } from './role_schema.ts';
import { ScopeKindName } from './scope_kind_schema.ts';
import {
	ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX,
	RoleGrantOfferJson
} from './role_grant_offer_schema.ts';
import { ROLE_GRANT_REVOKED_REASON_LENGTH_MAX } from './account_schema.ts';

/** Error reason — caller tried to offer themselves a role_grant. */
export const ERROR_ROLE_GRANT_OFFER_SELF_TARGET = 'role_grant_offer_self_target' as const;
/** Error reason — offer is declined, retracted, or superseded. */
export const ERROR_ROLE_GRANT_OFFER_TERMINAL = 'role_grant_offer_terminal' as const;
/** Error reason — offer's `expires_at` has passed. */
export const ERROR_ROLE_GRANT_OFFER_EXPIRED = 'role_grant_offer_expired' as const;
/** Error reason — offer does not exist or belongs to a different recipient (404-over-403 IDOR mask). */
export const ERROR_ROLE_GRANT_OFFER_NOT_FOUND = 'role_grant_offer_not_found' as const;
/** Error reason — the offered role does not include `'admin'` in its `RoleSpec.grant_paths` (nobody may offer it via this surface). */
export const ERROR_ROLE_GRANT_OFFER_ROLE_NOT_GRANTABLE =
	'role_grant_offer_role_not_grantable' as const;
/** Error reason — caller is not authorized to offer this role (default policy: caller lacks the role; consumer `authorize` callback may add further policy). */
export const ERROR_ROLE_GRANT_OFFER_NOT_AUTHORIZED = 'role_grant_offer_not_authorized' as const;
/** Error reason — actor-targeted offer was accepted or declined by an actor other than `to_actor_id`. */
export const ERROR_ROLE_GRANT_OFFER_ACTOR_MISMATCH = 'role_grant_offer_actor_mismatch' as const;
/** Error reason — `role_grant_offer_create` was called with a `to_actor_id` that does not belong to `to_account_id`. */
export const ERROR_ROLE_GRANT_OFFER_ACTOR_ACCOUNT_MISMATCH =
	'role_grant_offer_actor_account_mismatch' as const;
/**
 * Error reason — a grant path was asked to bind a builtin role to a scope
 * (builtin roles are global-only, see `is_builtin_role`). Refused by
 * `role_grant_assign`, `role_grant_offer_create`, and `role_grant_offer_accept`.
 */
export const ERROR_ROLE_GRANT_BUILTIN_SCOPED = 'role_grant_builtin_scoped' as const;
/**
 * Error reason — a grant input names a scope kind its role doesn't apply at:
 * one no registry declares, or one the role's
 * `RoleSpec.applicable_scope_kinds` doesn't list (any kind, for a global-only
 * role), or the global scope for a role with a `RoleSpec.scope_authority`. An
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
 * `admin` grant. A **403**: no web path grants `admin` to the keeper again
 * (bootstrap is one-shot and keeper is not web-grantable), so revoking it would
 * lock the keeper out of the admin surface for good. Twin of the Rust
 * `ERROR_CANNOT_REVOKE_KEEPER_ADMIN`.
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
 * Input for `role_grant_offer_create`, a `@fuzdev/fuz_schema` schema.
 *
 * `to_actor_id` (optional) narrows the offer to a specific actor on the
 * recipient account. When supplied, `role_grant_offer_accept` will only admit
 * the named actor — wrong-actor accepts reject with
 * `role_grant_offer_actor_mismatch`. The audit envelope's `target_actor_id` is
 * stamped from this column on the create / supersede / expire / retract
 * events. Omit (or pass null) for the account-grain default — any actor
 * on `to_account_id` may accept. Its id access is bound to `to_account_id`,
 * and it carries one disclosure: a successful offer tells the grantor that
 * the actor belongs to that account, the link `actor_lookup` and
 * `actor_search` hide.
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

/** Input for `role_grant_offer_accept`, a `@fuzdev/fuz_schema` schema. */
export const RoleGrantOfferAcceptInput = object({
	offer_id: meta(Uuid, {
		id_access: { kind: 'own', grain: 'account' },
		description: 'The offer to accept.'
	}),
	acting: ActingActor
});
export type RoleGrantOfferAcceptInput = Infer<typeof RoleGrantOfferAcceptInput>;

/** Input for `role_grant_offer_decline`, a `@fuzdev/fuz_schema` schema. */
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

/** Input for `role_grant_offer_retract`, a `@fuzdev/fuz_schema` schema. */
export const RoleGrantOfferRetractInput = object({
	offer_id: meta(Uuid, {
		id_access: { kind: 'own', grain: 'actor' },
		description: 'The offer to retract.'
	}),
	acting: ActingActor
});
export type RoleGrantOfferRetractInput = Infer<typeof RoleGrantOfferRetractInput>;

/**
 * Input for `role_grant_offer_list`, a `@fuzdev/fuz_schema` schema.
 * `account_id` is admin-only (inspect another account's inbox). An omitted
 * input reads as a fresh `{}`.
 */
export const RoleGrantOfferListInput = with_default_fn(
	object({
		account_id: meta(optional(nullable(Uuid)), {
			id_access: { kind: 'self_or_admin' },
			description: 'Admin-only — list offers for another account. Defaults to the caller.'
		}),
		acting: ActingActor
	}),
	() => ({})
);
export type RoleGrantOfferListInput = Infer<typeof RoleGrantOfferListInput>;

/**
 * Input for `role_grant_revoke`, a `@fuzdev/fuz_schema` schema. Admin-only
 * mutation that revokes an active role_grant on a target actor. `actor_id` is
 * the natural key — role_grants are actor-scoped, and the admin UI reads
 * `row.actor.id` straight from the listing. Deriving `actor_id` from
 * `account_id` would collapse under multi-actor accounts.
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

/**
 * Input for `role_grant_offer_history`, a `@fuzdev/fuz_schema` schema. Returns
 * every offer involving the account in either direction (recipient or
 * grantor), including terminal rows, newest first. `account_id` is
 * admin-only. An omitted input reads as a fresh `{}`. `offset` is bounded by
 * `Number.MAX_SAFE_INTEGER`, the integers every number holds exactly.
 */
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

/** Output for `role_grant_offer_create`, a `@fuzdev/fuz_schema` schema. */
export const RoleGrantOfferCreateOutput = object({
	offer: RoleGrantOfferJson
});
export type RoleGrantOfferCreateOutput = Infer<typeof RoleGrantOfferCreateOutput>;

/** Output for `role_grant_offer_accept`, a `@fuzdev/fuz_schema` schema. */
export const RoleGrantOfferAcceptOutput = object({
	role_grant_id: Uuid,
	offer: RoleGrantOfferJson,
	superseded_offer_ids: array(Uuid)
});
export type RoleGrantOfferAcceptOutput = Infer<typeof RoleGrantOfferAcceptOutput>;

/** Output for `role_grant_offer_decline` — the declined offer, as `accept` answers its own. */
export const RoleGrantOfferDeclineOutput = object({ offer: RoleGrantOfferJson });
export type RoleGrantOfferDeclineOutput = Infer<typeof RoleGrantOfferDeclineOutput>;

/** Output for `role_grant_offer_retract` — the retracted offer, as `accept` answers its own. */
export const RoleGrantOfferRetractOutput = object({ offer: RoleGrantOfferJson });
export type RoleGrantOfferRetractOutput = Infer<typeof RoleGrantOfferRetractOutput>;

/** Output for `role_grant_offer_list`, a `@fuzdev/fuz_schema` schema. */
export const RoleGrantOfferListOutput = object({ offers: array(RoleGrantOfferJson) });
export type RoleGrantOfferListOutput = Infer<typeof RoleGrantOfferListOutput>;

/** Output for `role_grant_offer_history`, a `@fuzdev/fuz_schema` schema. */
export const RoleGrantOfferHistoryOutput = object({ offers: array(RoleGrantOfferJson) });
export type RoleGrantOfferHistoryOutput = Infer<typeof RoleGrantOfferHistoryOutput>;

/** Output for `role_grant_revoke`, a `@fuzdev/fuz_schema` schema. */
export const RoleGrantRevokeOutput = object({
	ok: literal(true),
	revoked: literal(true)
});
export type RoleGrantRevokeOutput = Infer<typeof RoleGrantRevokeOutput>;

/**
 * Input for `role_grant_assign`, a `@fuzdev/fuz_schema` schema — the immediate
 * admin-only conferral path, the consent-free sibling of
 * `role_grant_offer_create`. An admin assigns a role_grant straight onto the
 * target actor; there is no offer for a grantee to accept. No `message` (no
 * offer to carry it on). `scope_kind` pairs with `scope_id` exactly as on
 * `role_grant_offer_create` — both or neither — and the grant row carries the
 * pair.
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

/** Output for `role_grant_assign`, a `@fuzdev/fuz_schema` schema. */
export const RoleGrantAssignOutput = object({
	ok: literal(true),
	role_grant_id: Uuid
});
export type RoleGrantAssignOutput = Infer<typeof RoleGrantAssignOutput>;

// -- Action specs -----------------------------------------------------------

/**
 * `rate_limit: 'account'` throttles offer-spam at the authenticated
 * grantor and bounds the account-existence oracle on `to_account_id` —
 * the same shape as `invite_create_action_spec` upstream addresses, where
 * a hostile authed caller iterates recipients to probe
 * `ERROR_ACCOUNT_NOT_FOUND` (and the actor-binding via
 * `ERROR_ROLE_GRANT_OFFER_ACTOR_ACCOUNT_MISMATCH`) as an enumeration
 * vector. Failure-outcome audit rows preserve the forensic trail; the
 * rate cap closes the budget.
 *
 * `credential_types: ['session']` — see `docs/security.md` §Credential-channel
 * gating. Offering spends the caller's authority to confer a role. Over a
 * leaked API token that is a privilege pivot onto another account: the leak
 * offers a role to an account its holder controls, that account accepts over
 * its own session, and the resulting role_grant outlives revoking the token.
 * Under a consumer `authorize` that delegates offering (a scoped holder
 * offering roles in its scope), every such holder's token would be a
 * role-minting credential. An offer is the grantor's consent act, as accepting
 * is the recipient's; scripted conferral is `role_grant_assign`'s, admin-gated
 * and narrowable by a token scope.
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
 * `rate_limit: 'account'`, matching `role_grant_offer_create`: every call locks
 * the offer row and reads its grant, and a replay of an accepted offer answers
 * without minting anything, so the account bucket is what bounds a loop of them.
 *
 * `credential_types: ['session']` — see `docs/security.md` §Credential-channel
 * gating. The offer verb that moves the *caller's own* authority: accepting a
 * pending admin offer over a leaked API token is a privilege pivot in the same
 * family the credential-lifecycle mutations are gated to prevent (the token is
 * account-wide and non-expiring, and the resulting role_grant outlives revoking
 * it). Consent inherently belongs to a human at a browser, and no automation
 * accepts an offer on its own behalf. `_create` carries the same gate (the
 * grantor's side of the consent); `_decline` / `_retract` stay ungated
 * deliberately — they destroy a pending offer and confer nothing.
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

export const role_grant_offer_list_action_spec = {
	method: 'role_grant_offer_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: RoleGrantOfferListInput,
	output: RoleGrantOfferListOutput,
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
 * `rate_limit: 'account'` bounds admin-side burn of `role_grant_revoke` —
 * the action is admin-gated and audit-trailed, but the per-account cap
 * keeps a single admin script from churning role_grants in a loop and
 * obscuring audit context for unrelated activity.
 */
export const role_grant_revoke_action_spec = {
	method: 'role_grant_revoke',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
	side_effects: true,
	input: RoleGrantRevokeInput,
	output: RoleGrantRevokeOutput,
	async: true,
	description:
		"Revoke an active role_grant on a target actor. Admin-only. Refuses the keeper account's global admin grant and the last active admin's. Supersedes any pending offers for the same (account, role, scope), and each pending offer the target actor made that its remaining grants no longer authorize. An admin revoke of a global grant also revokes the actor's grants of every role declared revoked with its role. Fires role_grant_revoke + role_grant_offer_supersede notifications.",
	error_reasons: [
		ERROR_ROLE_GRANT_NOT_FOUND,
		ERROR_ROLE_NOT_WEB_GRANTABLE,
		ERROR_CANNOT_REVOKE_KEEPER_ADMIN,
		ERROR_CANNOT_REVOKE_LAST_ADMIN
	],
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/**
 * `rate_limit: 'account'` bounds admin-side burn of `role_grant_assign` — the
 * action is admin-gated and audit-trailed, but the per-account cap matches
 * `role_grant_revoke` so a single admin script can't churn grants in a loop.
 */
export const role_grant_assign_action_spec = {
	method: 'role_grant_assign',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: ['admin'] },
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
	role_grant_offer_list_action_spec,
	role_grant_offer_history_action_spec,
	role_grant_revoke_action_spec,
	role_grant_assign_action_spec
];
