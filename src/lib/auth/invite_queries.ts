/**
 * Invite database queries.
 *
 * CRUD operations for the invite table — creating invites,
 * finding unclaimed matches, claiming, and cleanup.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { assert_row } from '../db/assert_row.ts';
import { is_pg_unique_violation } from '../db/pg_error.ts';
import { columns_sql, iso8601_timestamp_expr, qualify_columns } from '../db/sql_columns.ts';
import {
	list_page_after_sql,
	list_page_micros_sql,
	list_page_order_sql,
	to_list_page,
	type ListPage,
	type ListPagePosition,
	type ListPageRow
} from '../db/list_page.ts';
import {
	INVITE_LIST_CURSOR_GRAMMAR,
	type Invite,
	type CreateInviteInput,
	type InviteWithUsernamesJson
} from './invite_schema.ts';
import { query_account_lock_live_parties } from './account_queries.ts';

/**
 * The full `invite` column set, named explicitly so a row read fails loud on
 * schema drift — invite rows ride the `invite_create` / `invite_list` RPC
 * responses raw, so a `SELECT *` would silently carry a dropped or leftover
 * column into the strict-validated wire shapes (see `ACCOUNT_COLUMNS` in
 * `auth/account_queries.ts` for the outage class; the Rust twin names
 * columns at every invite site). Keep in sync with `Invite` and the
 * migration chain's end state.
 */
export const INVITE_COLUMNS = [
	'id',
	'email',
	'username',
	'claimed_by',
	'claimed_at',
	'created_at',
	'created_by'
] as const satisfies ReadonlyArray<keyof Invite>;

/** The `invite` timestamp override, by row qualifier (`''` bare, `i` for the username JOIN). */
const invite_expr = iso8601_timestamp_expr(INVITE_COLUMNS, ['claimed_at', 'created_at']);

/**
 * Error thrown by `query_create_invite` when an unclaimed invite already
 * reserves the email or the username: the partial unique index
 * `idx_invite_email_unclaimed` or `idx_invite_username_unclaimed` refused the
 * insert (SQLSTATE `23505`), which aborts the caller's transaction. Twin of
 * the Rust `InviteCreateError::Duplicate`.
 */
export class InviteDuplicateError extends Error {
	constructor() {
		super('an unclaimed invite already exists');
		this.name = 'InviteDuplicateError';
	}
}

/**
 * Error thrown by `query_create_invite` when the issuer is not an active
 * account: its actor is missing or tombstoned, or its account soft-deleted — a
 * delete that committed while the invite was in flight. Twin of the Rust
 * `InviteCreateError::IssuerNotActive`.
 */
export class InviteIssuerNotActiveError extends Error {
	constructor() {
		super('the issuer is not an active account');
		this.name = 'InviteIssuerNotActiveError';
	}
}

/**
 * Create an invite issued by the actor `input.created_by`.
 *
 * The issuer must be an active actor of a live account, checked here so every
 * caller — the spine's `invite_create` handler and a consumer minting invites
 * on its own path — gets the rule: an invite records no authority, so one
 * minted for an issuer deleted mid-flight would outlive the delete that should
 * have voided it. The issuer's account row is read under `FOR SHARE`
 * (`query_account_lock_live_parties`) before the insert: an account delete writes
 * its tombstone first, so a delete that wrote its tombstone before the read is
 * waited for if uncommitted and seen (the invite is refused), and one that
 * reaches the row after it waits for this transaction to
 * commit and then deletes the invite with the account's other unclaimed ones
 * (`query_invite_delete_unclaimed_by_creators`). The actor's tombstone is read
 * after the lock, so a delete waited on is seen there too.
 *
 * Run it inside the caller's transaction, which the lock spans — on the pool
 * the lock ends with its statement and orders nothing. Lock order: account
 * rows come before actor and `role_grant` rows, as the last-admin guard
 * (`query_count_active_accounts_with_global_role_locked`) takes them (account,
 * then actor, then grant). So take it before the transaction locks any actor
 * or `role_grant` row — or lock the issuer's account row first yourself
 * (`query_account_lock_live_many`), which this query then re-takes without
 * waiting: a transaction holding a lock on the issuer's admin grant while it
 * waits here on an account row a removal holds, while the removal's guard
 * waits on that grant, deadlocks.
 *
 * Callers that pre-check for account collisions on `email` / `username` do so
 * upstream. Twin of the Rust `query_create_invite`.
 *
 * @param deps - query dependencies (must be the caller's transaction)
 * @param input - the invite fields and its issuing actor
 * @returns the created invite
 * @mutates `invite` table - inserts the new row
 * @throws InviteIssuerNotActiveError if `created_by` names no actor, a tombstoned one, or one whose account is soft-deleted; nothing is inserted
 * @throws InviteDuplicateError if an unclaimed invite with the same email or username already exists
 */
export const query_create_invite = async (
	deps: QueryDeps,
	input: CreateInviteInput
): Promise<Invite> => {
	// The issuer's account row, through its actor, then its actors read under
	// the lock, so a delete it waited on is seen.
	const parties = await query_account_lock_live_parties(deps, { actor_ids: [input.created_by] });
	if (!parties.actor_is_live(input.created_by)) {
		throw new InviteIssuerNotActiveError();
	}
	let row;
	try {
		row = await deps.db.query_one<Invite>(
			`INSERT INTO invite (email, username, created_by)
			 VALUES ($1, $2, $3)
			 RETURNING ${columns_sql(INVITE_COLUMNS, invite_expr(''))}`,
			[input.email ?? null, input.username ?? null, input.created_by]
		);
	} catch (err: unknown) {
		if (is_pg_unique_violation(err)) throw new InviteDuplicateError();
		throw err;
	}
	return assert_row(row, 'INSERT INTO invite');
};

/**
 * Find an unclaimed invite matching email and/or username, taking a
 * row-level write lock on the matched row.
 *
 * Three scoping modes:
 *
 * - **Email-only invite** (email set, username NULL) → matches only if signup provides matching email.
 * - **Username-only invite** (username set, email NULL) → matches only if signup provides matching username.
 * - **Both-field invite** (both set) → requires BOTH email and username to match.
 *
 * Must run inside the same transaction as `query_invite_claim_unscoped`:
 * `FOR UPDATE` makes find + claim atomic, so a concurrent signup that
 * matched the same invite blocks on the lock until this transaction
 * commits/rolls back. After commit, the loser's `find_for_update`
 * returns no row (the winner flipped `claimed_at`) and falls through to
 * `ERROR_NO_MATCHING_INVITE` — no race window between find and claim.
 *
 * @param deps - query dependencies — `deps.db` MUST be a transaction
 * @param email - email to match (or null if signup provides none)
 * @param username - username to match
 * @returns the matching invite (locked), or `undefined`
 */
export const query_invite_find_unclaimed_match_for_update = async (
	deps: QueryDeps,
	email: string | null,
	username: string
): Promise<Invite | undefined> => {
	return deps.db.query_one<Invite>(
		`SELECT ${columns_sql(INVITE_COLUMNS, invite_expr(''))} FROM invite WHERE claimed_at IS NULL AND (
			(email IS NOT NULL AND username IS NULL
			 AND $1::text IS NOT NULL AND LOWER(email) = LOWER($1::text))
			OR
			(username IS NOT NULL AND email IS NULL
			 AND LOWER(username) = LOWER($2))
			OR
			(email IS NOT NULL AND username IS NOT NULL
			 AND $1::text IS NOT NULL AND LOWER(email) = LOWER($1::text)
			 AND LOWER(username) = LOWER($2))
		) ORDER BY invite.created_at ASC, invite.id ASC LIMIT 1
		FOR UPDATE`,
		[email, username]
	);
};

/**
 * Claim an invite by setting the claimed_by and claimed_at fields.
 *
 * The `_unscoped` suffix is the safety signal — the SQL only checks the
 * row state (`claimed_at IS NULL`), not whether the claiming account's
 * email or username matches the invite. Callers must scope the lookup
 * upstream through `query_invite_find_unclaimed_match_for_update`, which
 * also makes find + claim atomic. Skipping the find step lets a caller
 * claim any unclaimed invite by id.
 *
 * Mirrors the `query_session_revoke_by_hash_unscoped` precedent — there
 * is no scoped sibling because the scoping is provided by a separate
 * find query, not by an alternate variant of this query.
 *
 * @param deps - query dependencies
 * @param invite_id - the invite to claim
 * @param account_id - the account claiming the invite
 * @returns true if the invite was claimed, false if already claimed or not found
 * @mutates `invite` row - sets `claimed_by` and `claimed_at` when still unclaimed
 */
export const query_invite_claim_unscoped = async (
	deps: QueryDeps,
	invite_id: string,
	account_id: string
): Promise<boolean> => {
	const rows = await deps.db.query<{ id: string }>(
		`UPDATE invite SET claimed_by = $1, claimed_at = NOW()
		 WHERE id = $2 AND claimed_at IS NULL
		 RETURNING id`,
		[account_id, invite_id]
	);
	return rows.length > 0;
};

/**
 * A page of invites with resolved creator/claimer usernames, newest first
 * (`db/list_page.ts`). Claimed invites are kept as the record of who signed
 * up through which, so the table only grows; a keyset page doesn't skip or
 * repeat a row when invites are added between fetches. Twin of the Rust `query_invite_list_all_with_usernames`.
 *
 * @param deps - query dependencies
 * @param limit - the most invites the page holds
 * @param after - the position to read after, `null` for the first page
 * @returns a page of invites with `created_by_username` and `claimed_by_username`
 */
export const query_invite_list_all_with_usernames = async (
	deps: QueryDeps,
	limit: number,
	after: ListPagePosition | null
): Promise<ListPage<InviteWithUsernamesJson>> => {
	const rows = await deps.db.query<InviteWithUsernamesJson & ListPageRow>(
		`SELECT ${qualify_columns(INVITE_COLUMNS, 'i', invite_expr('i'))},
			act.name AS created_by_username,
			a.username AS claimed_by_username,
			${list_page_micros_sql('i')} AS page_micros
		 FROM invite i
		 LEFT JOIN actor act ON act.id = i.created_by
		 LEFT JOIN account a ON a.id = i.claimed_by
		 ${after ? `WHERE ${list_page_after_sql('i', 2, 3, 'uuid')}` : ''}
		 ORDER BY ${list_page_order_sql('i')}
		 LIMIT $1`,
		after ? [limit + 1, after.micros, after.id] : [limit + 1]
	);
	return to_list_page(
		rows,
		limit,
		({ page_micros: _, ...invite }) => invite,
		INVITE_LIST_CURSOR_GRAMMAR.tags[0]!
	);
};

/**
 * Delete an unclaimed invite.
 *
 * @param deps - query dependencies
 * @param id - the invite id
 * @returns true if deleted, false if not found or already claimed
 * @mutates `invite` table - deletes the row when still unclaimed
 */
export const query_invite_delete_unclaimed = async (
	deps: QueryDeps,
	id: string
): Promise<boolean> => {
	const rows = await deps.db.query<{ id: string }>(
		`DELETE FROM invite WHERE id = $1 AND claimed_at IS NULL RETURNING id`,
		[id]
	);
	return rows.length > 0;
};

/**
 * Delete every unclaimed invite issued by one of `created_by_actor_ids` — the
 * invite cascade of an account delete or purge.
 *
 * An invite records no authority, so one outliving its issuer's account would
 * still admit a signup. Deleting is how an invite is revoked
 * (`query_invite_delete_unclaimed`), so a voided invite answers a signup as a
 * revoked or unknown one does, and an undelete has nothing to bring back. A
 * claimed invite stays, as the record of the signup it admitted. Twin of the
 * Rust `query_invite_delete_unclaimed_by_creators`.
 *
 * @param deps - query dependencies
 * @param created_by_actor_ids - the issuing actors whose unclaimed invites end
 * @returns the ids of the deleted invites
 * @mutates `invite` table - deletes every unclaimed row created by `created_by_actor_ids`
 */
export const query_invite_delete_unclaimed_by_creators = async (
	deps: QueryDeps,
	created_by_actor_ids: ReadonlyArray<Uuid>
): Promise<Array<Uuid>> => {
	if (created_by_actor_ids.length === 0) return [];
	const rows = await deps.db.query<{ id: Uuid }>(
		`DELETE FROM invite
		 WHERE created_by = ANY($1) AND claimed_at IS NULL
		 RETURNING id`,
		[created_by_actor_ids]
	);
	return rows.map((row) => row.id);
};
