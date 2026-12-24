/**
 * Role grant offer queries: create, decline, retract, find and expire an offer,
 * accept one into a role grant, revoke a grant and supersede the offers that end
 * with it, and the offer locks and supersedes an account removal runs.
 *
 * A query that ends one offer takes the party allowed to end it, and answers an
 * offer of anyone else's as missing: the recipient's `to_account_id` to accept or
 * decline, the grantor's `from_actor_id` to retract.
 *
 * A query that writes several offers locks them in id order, after any account rows.
 * `docs/security.md` §Row Locks has the whole order.
 *
 * Only `query_accept_offer` writes audit rows. For the other changes the caller
 * writes them, a revoke's own row included.
 *
 * Twin of the Rust `fuz_auth/src/role_grant_offer_queries.rs`, where each error
 * class here is a `RoleGrantOfferError` variant.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';

import type { QueryDeps } from '../db/query_deps.ts';
import { assert_row } from '../db/assert_row.ts';
import { columns_sql, qualify_columns } from '../db/sql_columns.ts';
import type { RoleGrant } from './account_schema.ts';
import {
	ROLE_GRANT_OFFER_COLUMNS,
	role_grant_offer_expr,
	ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN,
	ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID,
	ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT
} from './role_grant_offer_sql.ts';
import {
	query_create_role_grant,
	query_role_grant_by_id,
	query_role_grant_find_active_for_actor,
	query_scope_lock_shared
} from './role_grant_queries.ts';
import { offer_pending_predicate, offer_rows_locked_in_id_order } from './role_grant_sql.ts';
import type {
	CreateRoleGrantOfferInput,
	RoleGrantOffer,
	SupersededOffer
} from './role_grant_offer_schema.ts';
import { query_audit_log, type AuditLogQueryDeps } from './audit_log_queries.ts';
import {
	query_account_by_id,
	query_account_lock_for_offer_accept,
	query_account_lock_for_revoke,
	query_account_lock_live_parties,
	query_actor_by_id,
	query_actor_on_account
} from './account_queries.ts';
import { role_grant_audit_metadata, type AuditLogEvent } from './audit_log_schema.ts';
import type { RequestActorContext } from './request_context.ts';
import { is_builtin_role, ROLE_KEEPER } from './role_schema.ts';

/**
 * Error thrown on accepting, declining or retracting an offer that is already
 * accepted, declined, retracted or superseded. `query_accept_offer` can return an
 * accepted offer's grant instead.
 */
export class RoleGrantOfferAlreadyTerminalError extends Error {
	constructor(offer_id: string) {
		super(`Offer ${offer_id} is already in a terminal state`);
		this.name = 'RoleGrantOfferAlreadyTerminalError';
	}
}

/**
 * Error thrown on accepting or declining a pending offer past its `expires_at`,
 * whether or not a sweep has audited the expiry.
 */
export class RoleGrantOfferExpiredError extends Error {
	constructor(offer_id: string) {
		super(`Offer ${offer_id} has expired`);
		this.name = 'RoleGrantOfferExpiredError';
	}
}

/**
 * Error thrown by `query_accept_offer` when the offer doesn't exist or belongs to
 * another recipient. The two are one answer, so a caller can't learn whether an
 * offer id exists. Decline and retract return `null` instead.
 */
export class RoleGrantOfferNotFoundError extends Error {
	constructor(offer_id: string) {
		super(`Offer ${offer_id} not found`);
		this.name = 'RoleGrantOfferNotFoundError';
	}
}

/**
 * Error thrown when an actor offers a role_grant to its own account, whichever of
 * the account's actors it names.
 */
export class RoleGrantOfferSelfTargetError extends Error {
	constructor() {
		super('Cannot offer a role_grant to your own account');
		this.name = 'RoleGrantOfferSelfTargetError';
	}
}

/**
 * Error thrown when an actor other than `to_actor_id` accepts or declines a pending,
 * unexpired actor-targeted offer. The recipient account may know the offer exists, so this
 * isn't masked as missing.
 */
export class RoleGrantOfferActorMismatchError extends Error {
	constructor(offer_id: string) {
		super(`Offer ${offer_id} is targeted to a different actor on this account`);
		this.name = 'RoleGrantOfferActorMismatchError';
	}
}

/**
 * Why `query_accept_offer` refused to mint a builtin-role grant.
 *
 * Each is a row no current grant path creates but a database can still hold
 * (a direct `query_role_grant_offer_create` call), so accept — the chokepoint
 * where an offer becomes a `role_grant` — checks them itself.
 *
 * - `bootstrap_only` — the offer is of `keeper`, which is bootstrap-only:
 *   never conferred through an offer, whoever made it.
 * - `scoped` — the offer binds a builtin role to a scope; builtin roles are
 *   global-only.
 *
 * A grantor that can no longer confer the offer is the separate
 * `RoleGrantOfferGrantorNotAuthorizedError`, for every role.
 */
export type BuiltinOfferRefusal = 'bootstrap_only' | 'scoped';

/**
 * Error thrown by `query_accept_offer` when the offer confers a builtin role
 * (`admin` / `keeper`) that this accept must not mint — `refusal` names the
 * rule. Carries the locked (still pending, untouched) offer so the caller can
 * audit the refusal with the offer's role and scope.
 */
export class RoleGrantOfferBuiltinRefusedError extends Error {
	readonly offer: RoleGrantOffer;
	readonly refusal: BuiltinOfferRefusal;
	constructor(offer: RoleGrantOffer, refusal: BuiltinOfferRefusal) {
		super(`Offer ${offer.id} is refused: ${refusal}`);
		this.name = 'RoleGrantOfferBuiltinRefusedError';
		this.offer = offer;
		this.refusal = refusal;
	}
}

/**
 * Error thrown by `query_accept_offer` when the offer's grantor can no longer
 * confer it (`OfferGrantorCheck.admits` refused it). An offer carries its
 * grantor's authority, so it is re-checked when the grant is minted, not only
 * when the offer was made. Carries the locked (still pending, untouched) offer so
 * the caller can audit the refusal.
 */
export class RoleGrantOfferGrantorNotAuthorizedError extends Error {
	readonly offer: RoleGrantOffer;
	constructor(offer: RoleGrantOffer) {
		super(`Offer ${offer.id} is refused: its grantor can no longer confer it`);
		this.name = 'RoleGrantOfferGrantorNotAuthorizedError';
		this.offer = offer;
	}
}

/**
 * Error thrown by `query_accept_offer` when a scoped offer's scope doesn't exist
 * (`OfferGrantorCheck.scope_exists` answered `false`), such as one deleted without
 * `query_role_grant_revoke_for_scope`, which would have superseded the offer.
 * Carries the locked (still pending, untouched) offer so the caller can audit
 * the refusal.
 */
export class RoleGrantOfferScopeNotFoundError extends Error {
	readonly offer: RoleGrantOffer;
	constructor(offer: RoleGrantOffer) {
		super(`Offer ${offer.id} is refused: its scope no longer exists`);
		this.name = 'RoleGrantOfferScopeNotFoundError';
		this.offer = offer;
	}
}

/**
 * The re-check of a pending offer: that its grantor may still confer it, and that
 * its scope still exists. `query_accept_offer` runs it before it mints, and
 * `query_revoke_role_grant` runs it over the revokee's outgoing offers, superseding
 * the ones it refuses. Built per request by `create_offer_grantor_check`
 * (`auth/role_grant_offer_actions.ts`), which has the rules. Twin of the Rust
 * `OfferGrantorCheck` (`fuz_auth/src/role_grant_offer_action_specs.rs`).
 */
export interface OfferGrantorCheck {
	/**
	 * Whether `offer`'s grantor may still confer it.
	 *
	 * @throws Error when a read inside it, or the mounting's `reauthorize`, fails
	 */
	admits: (offer: RoleGrantOffer) => Promise<boolean>;
	/**
	 * `admits` against a grantor context the caller read
	 * (`query_actor_authority_context` of `offer.from_actor_id`; `null` for a
	 * removed grantor) — for a caller judging several of one grantor's offers
	 * on one read, as a revoke does.
	 *
	 * @throws Error when `reauthorize` fails
	 */
	admits_with: (grantor: RequestActorContext | null, offer: RoleGrantOffer) => Promise<boolean>;
	/**
	 * Whether `offer`'s scope still exists — its kind's `ScopeKindMeta.exists`
	 * (`grant_scope_exists`); `true` for a global offer.
	 *
	 * @throws Error when the resolver fails
	 */
	scope_exists: (offer: RoleGrantOffer) => Promise<boolean>;
}

/**
 * An actor's current authority, read from the database: the actor, its account, and
 * its active grants. `null` when the actor or its account is missing or
 * tombstoned, since a removed actor confers nothing.
 *
 * The reads take no lock. For the answer to hold until the transaction commits, run
 * it after locking the actor's account row, as an accept
 * (`query_account_lock_for_offer_accept`) and a revoke
 * (`query_account_lock_for_revoke`) do. That lock doesn't hold off a scope teardown,
 * which ends the grants at its scope under the scope's lock (`docs/security.md`
 * §Row Locks).
 */
export const query_actor_authority_context = async (
	deps: QueryDeps,
	actor_id: Uuid
): Promise<RequestActorContext | null> => {
	const actor = await query_actor_by_id(deps, actor_id);
	if (!actor || actor.deleted_at !== null) return null;
	const account = await query_account_by_id(deps, actor.account_id);
	if (!account) return null;
	const role_grants = await query_role_grant_find_active_for_actor(deps, actor.id);
	return { account, actor, role_grants };
};

/**
 * Error thrown when `query_role_grant_offer_create` is called with a
 * `to_actor_id` that is no active actor of `to_account_id` — missing,
 * tombstoned, or another account's.
 */
export class RoleGrantOfferActorAccountMismatchError extends Error {
	constructor() {
		super('to_actor_id does not belong to to_account_id');
		this.name = 'RoleGrantOfferActorAccountMismatchError';
	}
}

/**
 * Error thrown when the recipient is not an active account.
 *
 * - By `query_role_grant_offer_create`: `to_account_id` names no account, a
 *   soft-deleted one, or one with no active actor. The cases are one refusal, so a
 *   caller learns nothing of a deleted recipient that a missing id wouldn't tell.
 * - By `query_accept_offer`: the accepting account is soft-deleted, or was purged
 *   after the accept first read the offer.
 */
export class RoleGrantOfferRecipientNotActiveError extends Error {
	constructor() {
		super('the recipient is not an active account');
		this.name = 'RoleGrantOfferRecipientNotActiveError';
	}
}

/**
 * Error thrown by `query_role_grant_offer_create` when the grantor is not an
 * active account: its actor is missing or tombstoned, or its account
 * soft-deleted — a delete that committed while the offer was in flight.
 */
export class RoleGrantOfferGrantorNotActiveError extends Error {
	constructor() {
		super('the grantor is not an active account');
		this.name = 'RoleGrantOfferGrantorNotActiveError';
	}
}

/**
 * Create an offer, or refresh the grantor's pending offer, an expired one included,
 * for the same `(to_account_id, role, scope_kind, scope_id, from_actor_id)`.
 *
 * A refresh keeps the row's id and `created_at`, and takes `message`, `expires_at`
 * and `to_actor_id` from the input: omitting `to_actor_id` widens an actor-targeted
 * offer back to the whole account. It also clears `expire_audited_at`, so the new
 * expiry is audited in its turn. An offer after a terminal one is a new row.
 *
 * Run it in a transaction, before that locks any actor, grant or offer row: it locks
 * both parties' account rows (`query_account_lock_live_parties`), so a concurrent
 * delete of either is seen here, or waits and then supersedes the offer. For a scoped
 * offer, call it before the transaction locks any row at all
 * (`query_scope_lock_shared` has the exceptions). A caller that checks the scope
 * exists takes that lock before the check.
 *
 * It checks the parties alone. Whether the grantor may confer the role, whether the
 * role applies at the scope, and whether the scope exists are the caller's to check,
 * as the `role_grant_offer_create` action does. `query_accept_offer` checks them again.
 *
 * @throws RoleGrantOfferSelfTargetError if the offering actor belongs to `to_account_id`, checked before the other refusals
 * @throws RoleGrantOfferRecipientNotActiveError if `to_account_id` is missing, soft-deleted, or has no active actor
 * @throws RoleGrantOfferActorAccountMismatchError if `to_actor_id` is set but is no active actor of `to_account_id`
 * @throws RoleGrantOfferGrantorNotActiveError if the grantor's actor or account is missing or tombstoned
 */
export const query_role_grant_offer_create = async (
	deps: QueryDeps,
	input: CreateRoleGrantOfferInput
): Promise<RoleGrantOffer> => {
	if (input.scope_id != null) await query_scope_lock_shared(deps, input.scope_id);
	// Both parties' account rows — the recipient by id, the grantor's through
	// its actor — locked in one statement in id order (the order the
	// last-admin guard locks its rows in, so the two never wait on each
	// other), and their actors read under the lock.
	const parties = await query_account_lock_live_parties(deps, {
		account_ids: [input.to_account_id],
		actor_ids: [input.from_actor_id]
	});
	// Self-target compares the **grantor** actor's account with
	// `to_account_id`: on a multi-actor account, "the offering actor's
	// account is the recipient" holds whichever of its actors offers. An
	// actor's account never changes, so its liveness doesn't matter here.
	if (parties.actor_account_id(input.from_actor_id) === input.to_account_id) {
		throw new RoleGrantOfferSelfTargetError();
	}
	// Then recipient first, grantor second. The recipient: a live account
	// with an active actor (the named one, when an actor is named).
	const recipient_actor_ids = parties.account_live_actor_ids(input.to_account_id);
	if (recipient_actor_ids.length === 0) {
		throw new RoleGrantOfferRecipientNotActiveError();
	}
	if (input.to_actor_id != null && !recipient_actor_ids.includes(input.to_actor_id)) {
		throw new RoleGrantOfferActorAccountMismatchError();
	}
	// The grantor: a live actor of a live account.
	if (!parties.actor_is_live(input.from_actor_id)) {
		throw new RoleGrantOfferGrantorNotActiveError();
	}
	const row = await deps.db.query_one<RoleGrantOffer>(
		`INSERT INTO role_grant_offer
			 (from_actor_id, to_account_id, to_actor_id, role, scope_kind, scope_id, message, expires_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		 ON CONFLICT (
		   to_account_id,
		   role,
		   COALESCE(scope_kind, '${ROLE_GRANT_OFFER_SCOPE_KIND_GLOBAL_TOKEN}'),
		   COALESCE(scope_id, '${ROLE_GRANT_OFFER_SCOPE_SENTINEL_UUID}'::uuid),
		   from_actor_id
		 )
		   WHERE ${offer_pending_predicate('')}
		 DO UPDATE SET
			 to_actor_id = EXCLUDED.to_actor_id,
			 message = EXCLUDED.message,
			 expires_at = EXCLUDED.expires_at,
			 expire_audited_at = NULL
		 RETURNING ${columns_sql(ROLE_GRANT_OFFER_COLUMNS, role_grant_offer_expr(''))}`,
		[
			input.from_actor_id,
			input.to_account_id,
			input.to_actor_id ?? null,
			input.role,
			input.scope_kind ?? null,
			input.scope_id ?? null,
			input.message ?? null,
			input.expires_at.toISOString()
		]
	);
	return assert_row(row, 'INSERT INTO role_grant_offer');
};

export interface DeclinedOffer extends RoleGrantOffer {
	/** The grantor's account, which a decline is audited and notified to. */
	from_account_id: Uuid;
}

export interface DeclineOfferInput {
	offer_id: Uuid;
	/** Account of the declining recipient — the IDOR guard. */
	to_account_id: Uuid;
	/**
	 * The declining actor, which must be `to_actor_id` when the offer names one. Not
	 * checked against `to_account_id`, as an accept's is.
	 */
	actor_id: Uuid;
	/** Not length-checked here, as `CreateRoleGrantOfferInput.message` isn't. */
	reason: string | null;
}

/**
 * Mark a pending offer declined. Returns `null` if the offer does not exist or
 * belongs to another account.
 *
 * A refused decline changes nothing. It is refused as terminal first, then as
 * expired, then for the actor mismatch, as an accept is.
 *
 * @throws RoleGrantOfferAlreadyTerminalError if the offer is already accepted, declined, retracted, or superseded
 * @throws RoleGrantOfferExpiredError if the offer is pending but past `expires_at`
 * @throws RoleGrantOfferActorMismatchError if the offer is pending and targeted to a different actor
 */
export const query_role_grant_offer_decline = async (
	deps: QueryDeps,
	input: DeclineOfferInput
): Promise<DeclinedOffer | null> => {
	const { offer_id, to_account_id, actor_id, reason } = input;
	const updated = await deps.db.query_one<DeclinedOffer>(
		`WITH updated AS (
			UPDATE role_grant_offer
			SET declined_at = NOW(), decline_reason = $3
			WHERE id = $1
			  AND to_account_id = $2
			  AND (to_actor_id IS NULL OR to_actor_id = $4)
			  AND expires_at > NOW()
			  AND ${offer_pending_predicate('')}
			-- raw columns; the outer grantor select formats them
			RETURNING ${columns_sql(ROLE_GRANT_OFFER_COLUMNS)}
		)
		${ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT}`,
		[offer_id, to_account_id, reason, actor_id]
	);
	if (updated) return updated;
	return resolve_terminal_or_missing(deps, offer_id, {
		to_account_id,
		recipient_actor_id: actor_id
	});
};

/**
 * Mark a pending offer retracted by its grantor, an expired one included. Returns
 * `null` if the offer does not exist or was made by a different actor.
 *
 * @throws RoleGrantOfferAlreadyTerminalError if the offer is already accepted, declined, retracted, or superseded
 */
export const query_role_grant_offer_retract = async (
	deps: QueryDeps,
	offer_id: string,
	from_actor_id: string
): Promise<RoleGrantOffer | null> => {
	const updated = await deps.db.query_one<RoleGrantOffer>(
		`UPDATE role_grant_offer
		 SET retracted_at = NOW()
		 WHERE id = $1
		   AND from_actor_id = $2
		   AND ${offer_pending_predicate('')}
		 RETURNING ${columns_sql(ROLE_GRANT_OFFER_COLUMNS, role_grant_offer_expr(''))}`,
		[offer_id, from_actor_id]
	);
	if (updated) return updated;
	return resolve_terminal_or_missing(deps, offer_id, { from_actor_id });
};

/**
 * Why a decline or a retract matched no row. Returns `null` for a missing offer or
 * another party's, and throws when the offer is terminal. Given
 * `recipient_actor_id`, it then throws for an expired offer, then for one targeted at
 * another actor, as accept does. Twin of the Rust `classify_missed_transition`.
 */
const resolve_terminal_or_missing = async (
	deps: QueryDeps,
	offer_id: string,
	scope: { to_account_id?: string; from_actor_id?: string; recipient_actor_id?: string }
): Promise<null> => {
	const conditions: Array<string> = ['id = $1'];
	const params: Array<unknown> = [offer_id];
	let idx = 2;
	if (scope.to_account_id) {
		conditions.push(`to_account_id = $${idx++}`);
		params.push(scope.to_account_id);
	}
	if (scope.from_actor_id) {
		conditions.push(`from_actor_id = $${idx++}`);
		params.push(scope.from_actor_id);
	}
	const row = await deps.db.query_one<RoleGrantOffer & { still_valid: boolean }>(
		`SELECT ${columns_sql(ROLE_GRANT_OFFER_COLUMNS, role_grant_offer_expr(''))}, expires_at > NOW() AS still_valid FROM role_grant_offer WHERE ${conditions.join(' AND ')}`,
		params
	);
	if (!row) return null;
	if (row.accepted_at || row.declined_at || row.retracted_at || row.superseded_at) {
		throw new RoleGrantOfferAlreadyTerminalError(offer_id);
	}
	if (scope.recipient_actor_id && !row.still_valid) {
		throw new RoleGrantOfferExpiredError(offer_id);
	}
	// a pending offer the recipient account owns, targeted to another of its actors
	if (
		scope.recipient_actor_id &&
		row.to_actor_id !== null &&
		row.to_actor_id !== scope.recipient_actor_id
	) {
		throw new RoleGrantOfferActorMismatchError(offer_id);
	}
	return null;
};

/**
 * List the pending offers to an account, whichever of its actors they target,
 * soonest expiry first. Expired offers are left out.
 */
export const query_role_grant_offer_find = async (
	deps: QueryDeps,
	to_account_id: string
): Promise<Array<RoleGrantOffer>> => {
	return deps.db.query<RoleGrantOffer>(
		`SELECT ${columns_sql(ROLE_GRANT_OFFER_COLUMNS, role_grant_offer_expr(''))} FROM role_grant_offer
		 WHERE to_account_id = $1
		   AND ${offer_pending_predicate('')}
		   AND expires_at > NOW()
		 ORDER BY role_grant_offer.expires_at ASC, role_grant_offer.id ASC`,
		[to_account_id]
	);
};

/**
 * List the offers to an account or by one of its actors, `limit` at a time, newest
 * first, terminal and expired offers included.
 */
export const query_role_grant_offer_history_for_account = async (
	deps: QueryDeps,
	account_id: string,
	limit = 100,
	offset = 0
): Promise<Array<RoleGrantOffer>> => {
	return deps.db.query<RoleGrantOffer>(
		`SELECT ${qualify_columns(ROLE_GRANT_OFFER_COLUMNS, 'o', role_grant_offer_expr('o'))} FROM role_grant_offer o
		 LEFT JOIN actor a ON a.id = o.from_actor_id
		 WHERE o.to_account_id = $1 OR a.account_id = $1
		 ORDER BY o.created_at DESC, o.id DESC
		 LIMIT $2 OFFSET $3`,
		[account_id, limit, offset]
	);
};

/**
 * Claim the pending offers past `expires_at` whose expiry has not been audited,
 * stamping `expire_audited_at` on each, and return them soonest-expiry first.
 *
 * Run it in the transaction that inserts the `role_grant_offer_expire` audit rows, so
 * a rollback undoes the stamps with them and the next sweep retries. No expiry is
 * audited twice: concurrent sweeps claim disjoint rows, and a claimed row matches
 * again only after a re-offer clears its stamp.
 */
export const query_role_grant_offer_sweep_expired = async (
	deps: QueryDeps
): Promise<Array<RoleGrantOffer>> => {
	return deps.db.query<RoleGrantOffer>(
		`WITH claimed AS (
			UPDATE role_grant_offer
			SET expire_audited_at = NOW()
			WHERE ${offer_rows_locked_in_id_order(
				'',
				`${offer_pending_predicate('')} AND expires_at <= NOW() AND expire_audited_at IS NULL`
			)}
			-- raw columns; the outer select formats them
			RETURNING ${columns_sql(ROLE_GRANT_OFFER_COLUMNS)}
		)
		SELECT ${qualify_columns(ROLE_GRANT_OFFER_COLUMNS, 'c', role_grant_offer_expr('c'))}
		FROM claimed c
		ORDER BY c.expires_at ASC, c.id ASC`
	);
};

export interface AcceptOfferInput {
	offer_id: Uuid;
	/** Account of the accepting recipient — the IDOR guard. */
	to_account_id: Uuid;
	/**
	 * The accepting actor, which will hold the role_grant. The accept is refused
	 * unless it belongs to `to_account_id`.
	 */
	actor_id: Uuid;
	/** Optional IP to stamp on the audit events. */
	ip?: string | null;
}

export interface AcceptOfferResult {
	/**
	 * The grant the offer resolved to. It is a new one, unless the actor already held
	 * an active grant of the same role and scope: then it is that grant unchanged,
	 * with its own `expires_at` and `source_offer_id`. On a replay
	 * (`created: false`) it may have expired since, so check `expires_at`.
	 */
	role_grant: RoleGrant;
	offer: RoleGrantOffer;
	/** The grantor's account, to notify. */
	from_account_id: Uuid;
	/**
	 * `true` when this call accepted the offer, even if the actor already held the
	 * grant. `false` when an earlier or concurrent call had: this one wrote nothing,
	 * and the caller has nothing to announce.
	 */
	created: boolean;
	/**
	 * The recipient's other pending offers that this accept ended, oldest first, for
	 * the caller to notify their grantors. Empty when `created` is `false`.
	 */
	superseded_offers: Array<SupersededOffer>;
	/**
	 * The audit rows this call wrote, for the caller to pass to `audit.notify` after
	 * the commit. Empty when `created` is `false`.
	 */
	audit_events: Array<AuditLogEvent>;
}

/**
 * Accept an offer: mint its role_grant, mark it accepted, supersede the recipient's
 * other pending offers of the same role and `scope_id`, and write the audit rows.
 *
 * Run it in a transaction, before the transaction locks any row: it takes the scope
 * lock of a scoped offer, both parties' account rows, then the offers
 * (`docs/security.md` §Row Locks).
 *
 * An accept of an offer already accepted returns its grant to the actor that got it,
 * with `created: false`, or throws as listed below. A refused accept writes nothing,
 * so the offer stays as it was.
 *
 * The superseded offers include expired ones and ones targeted at another actor of
 * the account.
 *
 * @mutates `role_grant` table - inserts the role_grant, unless the actor already holds an active one of the role and scope
 * @mutates `audit_log` table - writes `role_grant_offer_accept`, `role_grant_create` (also when the actor already held the grant), then a `role_grant_offer_supersede` per sibling
 * @throws RoleGrantOfferNotFoundError if the offer is missing or belongs to another recipient
 * @throws RoleGrantOfferRecipientNotActiveError if the recipient's account is soft-deleted, or purged during the call
 * @throws RoleGrantOfferAlreadyTerminalError if the offer is declined, retracted, or superseded, or accepted with its grant revoked or bound to another actor
 * @throws RoleGrantOfferExpiredError if the offer is pending but past `expires_at`
 * @throws RoleGrantOfferActorMismatchError if the offer is targeted to a different actor
 * @throws RoleGrantOfferBuiltinRefusedError if a builtin-role offer must not mint (`BuiltinOfferRefusal`)
 * @throws RoleGrantOfferGrantorNotAuthorizedError if the grantor can no longer confer the offer
 * @throws RoleGrantOfferScopeNotFoundError if the offer's scope doesn't exist
 * @throws Error if `actor_id` does not belong to `to_account_id`, or `check` fails
 */
export const query_accept_offer = async (
	deps: AuditLogQueryDeps,
	input: AcceptOfferInput,
	check: OfferGrantorCheck
): Promise<AcceptOfferResult> => {
	const { offer_id, to_account_id, actor_id, ip } = input;

	// The grantor, role and scope are written once with the offer and never
	// updated, so they are read without a lock: they name the rows to lock.
	// Everything the claim checks is checked on the claimed row.
	const head = await deps.db.query_one<
		Pick<RoleGrantOffer, 'from_actor_id' | 'role' | 'scope_id'> & { from_account_id: Uuid }
	>(
		`SELECT o.from_actor_id, o.role, o.scope_id, grantor.account_id AS from_account_id
		 FROM role_grant_offer o
		 JOIN actor grantor ON grantor.id = o.from_actor_id
		 WHERE o.id = $1 AND o.to_account_id = $2`,
		[offer_id, to_account_id]
	);
	if (!head) {
		throw new RoleGrantOfferNotFoundError(offer_id);
	}
	// A scoped offer's scope lock, holding nothing yet — before the claim, since
	// the grant insert takes it again, and a teardown holding it waits on the
	// claimed offer.
	if (head.scope_id !== null) await query_scope_lock_shared(deps, head.scope_id);
	// The grantor's account row, shared, beside the recipient's: the grantor is
	// re-checked under it, after the claim.
	if (!(await query_account_lock_for_offer_accept(deps, to_account_id, head.from_account_id))) {
		throw new RoleGrantOfferRecipientNotActiveError();
	}

	// Claim the offer and every pending sibling it may supersede — one
	// statement, in id order. A concurrent caller on any of these rows blocks
	// until this transaction ends, then sees the new state. No sibling can be
	// added meanwhile: an offer to the recipient takes its account row, which
	// this transaction holds. We defer writing `accepted_at` until the
	// role_grant row exists — the `role_grant_offer_role_grant_iff_accepted`
	// CHECK constraint demands both be set (or neither) at row-visibility time.
	//
	// Trailing `expires_at > NOW() AS still_valid` rides on the locked row so
	// the expiry branch below compares the **raw** column on Postgres' clock —
	// the projected `expires_at` is floored to the second, so comparing it in
	// JS would report expiry up to a second early.
	const claimed = await deps.db.query<
		RoleGrantOffer & { still_valid: boolean; from_account_id: Uuid }
	>(
		`SELECT ${qualify_columns(ROLE_GRANT_OFFER_COLUMNS, 'o', role_grant_offer_expr('o'))},
		        o.expires_at > NOW() AS still_valid,
		        grantor.account_id AS from_account_id
		 FROM role_grant_offer o
		 JOIN actor grantor ON grantor.id = o.from_actor_id
		 WHERE o.to_account_id = $2
		   AND (o.id = $1
		        OR (o.role = $3 AND o.scope_id IS NOT DISTINCT FROM $4
		            AND ${offer_pending_predicate('o')}))
		 ORDER BY o.id
		 FOR UPDATE OF o`,
		[offer_id, to_account_id, head.role, head.scope_id]
	);
	const locked_row = claimed.find((row) => row.id === offer_id);

	if (!locked_row) {
		throw new RoleGrantOfferNotFoundError(offer_id);
	}
	const sibling_ids = claimed.filter((row) => row.id !== offer_id).map((row) => row.id);

	// `still_valid` and `from_account_id` are not columns of the offer — split
	// them off so `locked` stays exactly `ROLE_GRANT_OFFER_COLUMNS`.
	const { still_valid, from_account_id, ...locked } = locked_row;

	if (locked.accepted_at) {
		// Already accepted (a replay, or a race winner already committed);
		// return the pre-existing role_grant.
		// `role_grant_offer_role_grant_iff_accepted` CHECK guarantees resulting_role_grant_id is non-null.
		const role_grant = await query_role_grant_by_id(deps, locked.resulting_role_grant_id!);
		// The idempotent answer stands only while the grant it names is
		// unrevoked: answering OK with a revoked grant's id would tell the
		// caller "you hold this role" when they don't.
		//
		// Multi-actor guard: two actors on the same recipient account may
		// both race an account-grain offer — the loser must not silently
		// receive the winner's role_grant (which would tell them "you got it"
		// while the actor on the role_grant is someone else). Treat the offer
		// as terminal for the loser.
		if (!role_grant || role_grant.revoked_at !== null || role_grant.actor_id !== actor_id) {
			throw new RoleGrantOfferAlreadyTerminalError(offer_id);
		}
		return {
			role_grant,
			offer: locked,
			from_account_id,
			created: false,
			superseded_offers: [],
			audit_events: []
		};
	}

	if (locked.declined_at || locked.retracted_at || locked.superseded_at) {
		throw new RoleGrantOfferAlreadyTerminalError(offer_id);
	}

	// Expiry check AFTER the accepted-path: a validly-accepted offer past its
	// expires_at still returns the role_grant idempotently. Only pending offers
	// past expiry reach this branch.
	if (!still_valid) {
		throw new RoleGrantOfferExpiredError(offer_id);
	}

	// Before the account check below, so a wrong actor is the mismatch whatever its
	// account.
	if (locked.to_actor_id != null && locked.to_actor_id !== actor_id) {
		throw new RoleGrantOfferActorMismatchError(offer_id);
	}

	// Builtin-role offers (`BuiltinOfferRefusal`).
	if (is_builtin_role(locked.role)) {
		let refusal: BuiltinOfferRefusal | null = null;
		if (locked.role === ROLE_KEEPER) {
			refusal = 'bootstrap_only';
		} else if (locked.scope_id !== null) {
			refusal = 'scoped';
		}
		if (refusal !== null) {
			throw new RoleGrantOfferBuiltinRefusedError(locked, refusal);
		}
	}

	// An offer carries its grantor's authority: re-checked now, under the
	// grantor's account lock taken before the claim, so a grant the grantor lost
	// since the offer was made (revoked, expired) or a grantor removed since
	// refuses it.
	if (!(await check.admits(locked))) {
		throw new RoleGrantOfferGrantorNotAuthorizedError(locked);
	}
	// The offer's scope, after its grantor, as create checks it after
	// `authorize`: read under the scope lock taken before the claim, so a
	// teardown that committed first is seen and one still to come waits.
	if (!(await check.scope_exists(locked))) {
		throw new RoleGrantOfferScopeNotFoundError(locked);
	}

	if (!(await query_actor_on_account(deps, actor_id, to_account_id))) {
		throw new Error(
			`Accepting actor ${actor_id} does not belong to account ${to_account_id} (offer ${offer_id})`
		);
	}

	// Insert the role_grant through the shared idempotent grant — if the actor
	// already holds an active grant of the same (role, scope_kind, scope), it
	// returns that row, without this grantor or source offer stamped on it.
	const role_grant = await query_create_role_grant(deps, {
		actor_id,
		role: locked.role,
		scope_kind: locked.scope_kind,
		scope_id: locked.scope_id,
		granted_by: locked.from_actor_id,
		source_offer_id: locked.id
	});

	// Single UPDATE sets both sides of the CHECK constraint at once.
	const offer_accepted = await deps.db.query_one<RoleGrantOffer>(
		`UPDATE role_grant_offer
		 SET accepted_at = NOW(), resulting_role_grant_id = $2
		 WHERE id = $1
		 RETURNING ${columns_sql(ROLE_GRANT_OFFER_COLUMNS, role_grant_offer_expr(''))}`,
		[locked.id, role_grant.id]
	);
	const offer = assert_row(offer_accepted, 'mark offer accepted');

	// Only the rows the claim locked.
	const superseded =
		sibling_ids.length === 0
			? []
			: await deps.db.query<SupersededOffer>(
					`WITH updated AS (
						UPDATE role_grant_offer
						SET superseded_at = NOW()
						WHERE id = ANY($1) AND ${offer_pending_predicate('')}
						-- raw columns; the outer grantor select formats them
						RETURNING ${columns_sql(ROLE_GRANT_OFFER_COLUMNS)}
					)
					${ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT}`,
					[sibling_ids]
				);

	// Emit audit events in-transaction (atomic with the role_grant insert).
	const offer_accept_event = await query_audit_log(deps, {
		event_type: 'role_grant_offer_accept',
		actor_id,
		account_id: to_account_id,
		target_account_id: to_account_id,
		target_actor_id: actor_id,
		ip: ip ?? null,
		metadata: {
			offer_id: offer.id,
			role_grant_id: role_grant.id,
			role: offer.role,
			scope_id: offer.scope_id
		}
	});
	const role_grant_create_event = await query_audit_log(deps, {
		event_type: 'role_grant_create',
		actor_id,
		account_id: to_account_id,
		target_account_id: to_account_id,
		target_actor_id: actor_id,
		ip: ip ?? null,
		metadata: role_grant_audit_metadata(
			{
				role: offer.role,
				role_grant_id: role_grant.id,
				scope_kind: offer.scope_kind,
				scope_id: offer.scope_id
			},
			{ source_offer_id: offer.id }
		)
	});
	const supersede_events: Array<AuditLogEvent> = [];
	for (const sibling of superseded) {
		supersede_events.push(
			await query_audit_log(deps, {
				event_type: 'role_grant_offer_supersede',
				actor_id,
				account_id: to_account_id,
				target_account_id: to_account_id,
				target_actor_id: sibling.to_actor_id,
				ip: ip ?? null,
				metadata: {
					offer_id: sibling.id,
					role: sibling.role,
					scope_id: sibling.scope_id,
					reason: 'sibling_accepted',
					cause_id: offer.id
				}
			})
		);
	}

	return {
		role_grant,
		offer,
		from_account_id,
		created: true,
		superseded_offers: superseded,
		audit_events: [offer_accept_event, role_grant_create_event, ...supersede_events]
	};
};

/**
 * Supersede every pending offer **made by** one of `from_actor_ids`, for the
 * removal of their account (delete or purge). A removed grantor confers nothing.
 *
 * The caller writes a `role_grant_offer_supersede` audit event per returned offer and
 * queues its notifications (`queue_supersede_notifications`). A caller that writes
 * other offers too locks them all first
 * (`query_role_grant_offer_lock_for_account_removal`).
 *
 * @returns the superseded offers, oldest first
 */
export const query_role_grant_offer_supersede_outgoing = async (
	deps: QueryDeps,
	from_actor_ids: ReadonlyArray<Uuid>
): Promise<Array<SupersededOffer>> => {
	if (from_actor_ids.length === 0) return [];
	return deps.db.query<SupersededOffer>(
		`WITH updated AS (
			UPDATE role_grant_offer
			SET superseded_at = NOW()
			WHERE ${offer_rows_locked_in_id_order(
				'',
				`from_actor_id = ANY($1) AND ${offer_pending_predicate('')}`
			)}
			-- raw columns; the outer grantor select formats them
			RETURNING ${columns_sql(ROLE_GRANT_OFFER_COLUMNS)}
		)
		${ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT}`,
		[from_actor_ids]
	);
};

/**
 * Supersede every pending offer **made to** `to_account_id`, or to one of its
 * actors, for the account's delete or purge. Left pending through a delete, an offer
 * would come back with an undelete and could then be accepted.
 *
 * The caller writes a `role_grant_offer_supersede` audit event per returned offer and
 * queues its notifications (`queue_supersede_notifications`). A caller that writes
 * other offers too locks them all first
 * (`query_role_grant_offer_lock_for_account_removal`).
 *
 * @returns the superseded offers, oldest first
 */
export const query_role_grant_offer_supersede_incoming = async (
	deps: QueryDeps,
	to_account_id: Uuid
): Promise<Array<SupersededOffer>> => {
	return deps.db.query<SupersededOffer>(
		`WITH updated AS (
			UPDATE role_grant_offer
			SET superseded_at = NOW()
			WHERE ${offer_rows_locked_in_id_order(
				'',
				`to_account_id = $1 AND ${offer_pending_predicate('')}`
			)}
			-- raw columns; the outer grantor select formats them
			RETURNING ${columns_sql(ROLE_GRANT_OFFER_COLUMNS)}
		)
		${ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT}`,
		[to_account_id]
	);
};

/**
 * Lock every pending offer an account removal supersedes, the ones its actors made
 * and the ones made to it, in one statement, in id order.
 *
 * Run it in the removal's transaction, once that holds the account's row (which keeps
 * new offers out) and before the two supersedes. Each of those locks one set, so
 * without this lock the removal could deadlock with another writer of both
 * (`docs/security.md` §Row Locks).
 */
export const query_role_grant_offer_lock_for_account_removal = async (
	deps: QueryDeps,
	to_account_id: Uuid,
	from_actor_ids: ReadonlyArray<Uuid>
): Promise<void> => {
	await deps.db.query(
		`SELECT id FROM role_grant_offer
		 WHERE (to_account_id = $1 OR from_actor_id = ANY($2))
		   AND ${offer_pending_predicate('')}
		 ORDER BY id
		 FOR UPDATE`,
		[to_account_id, from_actor_ids]
	);
};

/**
 * Lock every pending offer a revoke may supersede (`query_revoke_role_grant`) in one
 * statement, in id order: the offers to the revokee's account of the revoked grant's
 * role and scope, and every offer the revokee's actor made.
 *
 * Taken after the revokee's account row (`query_account_lock_for_revoke`), which
 * keeps new offers out, and before the grant's update. A scope teardown
 * (`query_role_grant_revoke_for_scope`) locks its offers before its grants too, so the
 * other order can deadlock with one.
 *
 * @param actor_id - the revokee actor
 */
export const query_role_grant_offer_lock_for_revoke = async (
	deps: QueryDeps,
	actor_id: Uuid,
	role: string,
	scope_id: Uuid | null
): Promise<void> => {
	await deps.db.query(
		`SELECT id FROM role_grant_offer
		 WHERE ((to_account_id = (SELECT account_id FROM actor WHERE id = $1)
		         AND role = $2 AND scope_id IS NOT DISTINCT FROM $3)
		        OR from_actor_id = $1)
		   AND ${offer_pending_predicate('')}
		 ORDER BY id
		 FOR UPDATE`,
		[actor_id, role, scope_id]
	);
};

/**
 * Lock every pending offer that an admin's revoke of a global grant and its
 * `revoked_with` cascade may supersede, in one statement, in id order: the offers the
 * revokee's actor made, and the offers to its account of the anchor role (global) or
 * of a dependent role (at any scope).
 *
 * Taken after the revokee's account row (`query_account_lock_for_revoke`) and before
 * the first grant update. Each revoke's own lock
 * (`query_role_grant_offer_lock_for_revoke`) then re-takes rows already held. Without
 * this one, the cascade would lock offers batch by batch and could deadlock with a
 * teardown of one of the dependents' scopes.
 *
 * @param actor_id - the revokee actor
 * @param anchor_role - the revoked global grant's role
 * @param dependent_roles - the roles declared `revoked_with` it
 */
export const query_role_grant_offer_lock_for_revoke_cascade = async (
	deps: QueryDeps,
	actor_id: Uuid,
	anchor_role: string,
	dependent_roles: ReadonlyArray<string>
): Promise<void> => {
	await deps.db.query(
		`SELECT id FROM role_grant_offer
		 WHERE (from_actor_id = $1
		        OR (to_account_id = (SELECT account_id FROM actor WHERE id = $1)
		            AND ((role = $2 AND scope_id IS NULL) OR role = ANY($3))))
		   AND ${offer_pending_predicate('')}
		 ORDER BY id
		 FOR UPDATE`,
		[actor_id, anchor_role, dependent_roles]
	);
};

/** What `query_revoke_role_grant` revoked, and the offers it ended. */
export interface RevokeRoleGrantResult {
	id: Uuid;
	role: string;
	scope_kind: string | null;
	scope_id: Uuid | null;
	/**
	 * The pending offers the revoke ended: the ones to the revokee's account, then the
	 * ones its actor made, each set oldest first. The caller writes a
	 * `role_grant_offer_supersede` audit event per entry, with `reason`
	 * `'role_grant_revoked'` and `cause_id` the revoked grant's id, and queues its
	 * notifications (`queue_supersede_notifications`).
	 */
	superseded_offers: Array<SupersededOffer>;
}

/**
 * Revoke an actor's role_grant and supersede the pending offers that end with it.
 * Returns `null` if the grant is not found, already revoked, or another actor's, with
 * nothing written.
 *
 * Two sets of offers are superseded with the grant:
 *
 * - the pending offers to the revokee's account of the grant's role and `scope_id`,
 *   since accepting one after the revoke would hand the role straight back
 * - each pending offer the revokee's actor made that fails `check`. The rest stay
 *   pending.
 *
 * Run it in a transaction: a `check` that throws does so after the grant's update,
 * which only a rollback undoes. The revokee's account row is locked first, then both
 * sets of offers, then the grant (`query_role_grant_offer_lock_for_revoke` has why).
 *
 * @param actor_id - the actor that must hold the grant, the IDOR guard
 * @param revoked_by - the revoking actor. Pass it for an admin's revoke of a global role: a revoke stamped `null` doesn't stop the holder from taking the role back by self-service (`query_account_global_role_revoke_stands`)
 * @param reason - free-form, stamped on `role_grant.revoked_reason`
 * @throws Error if `check` throws
 */
export const query_revoke_role_grant = async (
	deps: QueryDeps,
	check: OfferGrantorCheck,
	role_grant_id: Uuid,
	actor_id: Uuid,
	revoked_by: Uuid | null,
	reason?: string | null
): Promise<RevokeRoleGrantResult | null> => {
	await query_account_lock_for_revoke(deps, actor_id);
	// the role and scope name the offers to lock; written once with the grant
	const target = await deps.db.query_one<{ role: string; scope_id: Uuid | null }>(
		`SELECT role, scope_id FROM role_grant WHERE id = $1 AND actor_id = $2 AND revoked_at IS NULL`,
		[role_grant_id, actor_id]
	);
	if (!target) return null;
	await query_role_grant_offer_lock_for_revoke(deps, actor_id, target.role, target.scope_id);
	const rows = await deps.db.query<{
		id: Uuid;
		role: string;
		scope_kind: string | null;
		scope_id: Uuid | null;
	}>(
		`UPDATE role_grant SET revoked_at = NOW(), revoked_by = $3, revoked_reason = $4
		 WHERE id = $1 AND actor_id = $2 AND revoked_at IS NULL
		 RETURNING id, role, scope_kind, scope_id`,
		[role_grant_id, actor_id, revoked_by ?? null, reason ?? null]
	);
	const revoked = rows[0];
	if (!revoked) return null;
	// The match keys on `scope_id` alone, so it takes an offer that names the
	// same id under another `scope_kind` too, as the lock above does.
	const incoming = await deps.db.query<SupersededOffer>(
		`WITH updated AS (
			UPDATE role_grant_offer o
			SET superseded_at = NOW()
			WHERE ${offer_rows_locked_in_id_order(
				'o',
				`to_account_id = (SELECT account_id FROM actor WHERE id = $1)
				  AND role = $2 AND scope_id IS NOT DISTINCT FROM $3 AND ${offer_pending_predicate('')}`
			)}
			-- raw columns; the outer grantor select formats them
			RETURNING ${qualify_columns(ROLE_GRANT_OFFER_COLUMNS, 'o')}
		)
		${ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT}`,
		[actor_id, revoked.role, revoked.scope_id]
	);
	// The actor's outgoing offers, re-checked against the grants it keeps —
	// every row is held by the lock above, and the grant's update is visible to
	// the re-check's reads in this transaction.
	const pending_outgoing = await deps.db.query<RoleGrantOffer>(
		`SELECT ${columns_sql(ROLE_GRANT_OFFER_COLUMNS, role_grant_offer_expr(''))}
		 FROM role_grant_offer
		 WHERE from_actor_id = $1 AND ${offer_pending_predicate('')}
		 ORDER BY id`,
		[actor_id]
	);
	const unauthorized: Array<Uuid> = [];
	if (pending_outgoing.length > 0) {
		// the revokee's authority as it stands now, read once for its offers
		const grantor = await query_actor_authority_context(deps, actor_id);
		for (const offer of pending_outgoing) {
			if (!(await check.admits_with(grantor, offer)) || !(await check.scope_exists(offer))) {
				unauthorized.push(offer.id);
			}
		}
	}
	const outgoing =
		unauthorized.length === 0
			? []
			: await deps.db.query<SupersededOffer>(
					`WITH updated AS (
						UPDATE role_grant_offer
						SET superseded_at = NOW()
						WHERE id = ANY($1) AND ${offer_pending_predicate('')}
						-- raw columns; the outer grantor select formats them
						RETURNING ${columns_sql(ROLE_GRANT_OFFER_COLUMNS)}
					)
					${ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT}`,
					[unauthorized]
				);
	return {
		id: revoked.id,
		role: revoked.role,
		scope_kind: revoked.scope_kind,
		scope_id: revoked.scope_id,
		superseded_offers: [...incoming, ...outgoing]
	};
};
