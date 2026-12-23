/**
 * Role grant offer types and client-safe schemas.
 *
 * An offer is a pending grant awaiting recipient consent. It ends at most once: at
 * most one of `accepted_at`, `declined_at`, `retracted_at` and `superseded_at` is set
 * (the `role_grant_offer_single_terminal` CHECK). Expiry sets none of them, so an
 * expired offer still counts as pending.
 *
 * Table DDL lives in `auth/migrations/`, the SQL constants in
 * `auth/role_grant_offer_sql.ts`.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import { nullable, object, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { Timestamp, Uuid as UuidSchema, bounded_string, type Uuid } from '../primitive_schemas.ts';
import { RoleName } from './role_schema.ts';
import { ScopeKindName } from './scope_kind_schema.ts';

/** Maximum length of the optional message attached to an offer, and of a decline reason, in UTF-16 code units. */
export const ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX = 500;

/** Default TTL for a newly created offer, 30 days in milliseconds. */
export const ROLE_GRANT_OFFER_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Role grant offer row as returned by the database. */
export interface RoleGrantOffer {
	id: Uuid;
	from_actor_id: Uuid;
	to_account_id: Uuid;
	/**
	 * The one actor of `to_account_id` that may accept or decline the offer. `null`
	 * means any of the account's actors may.
	 */
	to_actor_id: Uuid | null;
	role: string;
	/**
	 * The kind of thing `scope_id` names, `null` exactly when `scope_id` is (the
	 * `role_grant_offer_scope_kind_paired` CHECK).
	 */
	scope_kind: string | null;
	scope_id: Uuid | null;
	message: string | null;
	created_at: string;
	expires_at: string;
	accepted_at: string | null;
	declined_at: string | null;
	decline_reason: string | null;
	retracted_at: string | null;
	/**
	 * When another event ended the offer: the recipient accepted another offer of its
	 * role and scope or had that grant revoked, it failed the re-check when a grant of
	 * its grantor was revoked (`OfferGrantorCheck`), either party's account was removed,
	 * or its scope was torn down.
	 */
	superseded_at: string | null;
	/** The grant the accept resolved to, which can be one the actor already held. `null` unless accepted. */
	resulting_role_grant_id: Uuid | null;
	/**
	 * When the expiry sweep audited this offer's expiry
	 * (`query_role_grant_offer_sweep_expired`). A re-offer clears it. Not a lifecycle
	 * state, and server-only: `to_role_grant_offer_json` drops it, and the strict
	 * `RoleGrantOfferJson` would reject it.
	 */
	expire_audited_at: string | null;
}

/**
 * A superseded offer with its grantor's account, so a caller can notify the
 * grantor (`role_grant_offer_supersede`) without another read.
 */
export interface SupersededOffer extends RoleGrantOffer {
	from_account_id: Uuid;
}

export interface CreateRoleGrantOfferInput {
	from_actor_id: Uuid;
	to_account_id: Uuid;
	/**
	 * The one actor that may accept or decline the offer, which must be an active
	 * actor of `to_account_id`. Without it, any of the account's actors may.
	 */
	to_actor_id?: Uuid | null;
	role: string;
	/**
	 * The kind of thing `scope_id` names. Set both or neither, or the insert fails a
	 * CHECK. It isn't checked against the scope kind registry here.
	 */
	scope_kind?: string | null;
	scope_id?: Uuid | null;
	/**
	 * Not length-checked here: one over `ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX` is
	 * stored, and `RoleGrantOfferJson` then refuses the offer.
	 */
	message?: string | null;
	/** Typically `ROLE_GRANT_OFFER_DEFAULT_TTL_MS` from now. A past date is accepted, as an expired offer. */
	expires_at: Date;
}

/**
 * Client-safe role_grant offer data, a `@fuzdev/fuz_schema` schema. `role` is
 * a `RoleName` and `scope_kind` a `ScopeKindName` or `null`, so a row holding
 * a name off either grammar fails it.
 */
export const RoleGrantOfferJson = meta(
	object({
		id: meta(UuidSchema, { description: 'Offer id.' }),
		from_actor_id: meta(UuidSchema, { description: 'Actor that issued the offer.' }),
		to_account_id: meta(UuidSchema, { description: 'Account the offer is directed to.' }),
		to_actor_id: meta(nullable(UuidSchema), {
			description:
				'Optional actor-grain target on the recipient account. When set, only this actor may accept; when null any actor on `to_account_id` may accept.'
		}),
		role: meta(RoleName, { description: 'Role being offered.' }),
		scope_kind: meta(nullable(ScopeKindName), {
			description:
				'Machine-readable kind tag for `scope_id` — paired-null with `scope_id` (both null for global, both non-null for scoped).'
		}),
		scope_id: meta(nullable(UuidSchema), {
			description:
				'Scope the offered role_grant applies to (e.g. a classroom id). `null` for global role_grants.'
		}),
		message: meta(nullable(bounded_string({ max: ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX })), {
			description: 'Optional free-form note from the grantor.'
		}),
		created_at: meta(Timestamp, { description: 'ISO timestamp when the offer was created.' }),
		expires_at: meta(Timestamp, {
			description: 'ISO timestamp after which the offer is no longer valid.'
		}),
		accepted_at: meta(nullable(Timestamp), {
			description: 'ISO timestamp when the offer was accepted.'
		}),
		declined_at: meta(nullable(Timestamp), {
			description: 'ISO timestamp when the offer was declined.'
		}),
		decline_reason: meta(nullable(bounded_string({ max: ROLE_GRANT_OFFER_MESSAGE_LENGTH_MAX })), {
			description: 'Optional reason given on decline.'
		}),
		retracted_at: meta(nullable(Timestamp), {
			description: 'ISO timestamp when the grantor retracted the offer.'
		}),
		superseded_at: meta(nullable(Timestamp), {
			description:
				'ISO timestamp when a cascade ended this pending offer: a sibling accept, a revoke of the recipient’s grant of its role and scope, a revoke that left its grantor unable to confer it, the removal of either party’s account, or the teardown of its scope.'
		}),
		resulting_role_grant_id: meta(nullable(UuidSchema), {
			description: 'Role grant produced by accepting this offer. `null` until/unless accepted.'
		})
	}),
	{ description: 'A role_grant offer — a pending grant awaiting recipient consent.' }
);
export type RoleGrantOfferJson = Infer<typeof RoleGrantOfferJson>;

/** The client-safe fields of an offer row, without `expire_audited_at`. Validates nothing. */
export const to_role_grant_offer_json = (offer: RoleGrantOffer): RoleGrantOfferJson => ({
	id: offer.id,
	from_actor_id: offer.from_actor_id,
	to_account_id: offer.to_account_id,
	to_actor_id: offer.to_actor_id,
	role: offer.role,
	scope_kind: offer.scope_kind,
	scope_id: offer.scope_id,
	message: offer.message,
	created_at: offer.created_at,
	expires_at: offer.expires_at,
	accepted_at: offer.accepted_at,
	declined_at: offer.declined_at,
	decline_reason: offer.decline_reason,
	retracted_at: offer.retracted_at,
	superseded_at: offer.superseded_at,
	resulting_role_grant_id: offer.resulting_role_grant_id
});
