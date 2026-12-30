/**
 * Queries over the `invite` table.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { assert_row } from '../db/assert_row.ts';
import { is_pg_unique_violation } from '../db/pg_error.ts';
import { columns_sql, iso8601_timestamp_expr, qualify_columns } from '../db/sql_columns.ts';
import {
	find_page_after_sql,
	find_page_micros_sql,
	find_page_order_sql,
	to_find_page,
	type FindPage,
	type FindPagePosition,
	type FindPageRow
} from '../db/find_page.ts';
import {
	INVITE_FIND_CURSOR_GRAMMAR,
	type Invite,
	type CreateInviteInput,
	type InviteWithUsernamesJson
} from './invite_schema.ts';
import { query_account_lock_live_parties } from './account_queries.ts';

/**
 * The full `invite` column set, named so a read fails loud on schema drift
 * (`ACCOUNT_COLUMNS`): invite rows go out raw in the `invite_create` and
 * `invite_find` responses. Keep in sync with `Invite` and the `invite` DDL.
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
 * account: its actor is missing or tombstoned, or its account soft-deleted. Twin
 * of the Rust `InviteCreateError::IssuerNotActive`.
 */
export class InviteIssuerNotActiveError extends Error {
	constructor() {
		super('the issuer is not an active account');
		this.name = 'InviteIssuerNotActiveError';
	}
}

/**
 * Create an invite issued by the actor `input.created_by`, which must be an
 * active actor of a live account.
 *
 * An account delete also deletes the account's unclaimed invites
 * (`query_invite_delete_unclaimed_by_creators`), so the issuer's account row is
 * locked before the insert (`query_account_lock_live_parties`). A delete that
 * commits first refuses the invite. One that comes after waits for this
 * transaction, then deletes it.
 *
 * Run it inside the caller's transaction: on the pool the lock ends with its
 * statement and orders nothing. Call it before the transaction locks any actor
 * or `role_grant` row, or lock the issuer's account row first yourself
 * (`query_account_lock_live_many`). The other order can deadlock with the
 * last-admin guard (`query_count_active_accounts_with_global_role_locked`).
 *
 * It doesn't refuse an email or username that an account already has: check that
 * before. Twin of the Rust `query_create_invite`.
 *
 * @param deps - query dependencies (must be the caller's transaction)
 * @throws InviteIssuerNotActiveError if `created_by` names no actor, a tombstoned one, or one whose account is soft-deleted; nothing is inserted
 * @throws InviteDuplicateError if an unclaimed invite with the same email or username, in any case, already exists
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
 * Find the oldest unclaimed invite that admits a signup, and lock its row for
 * the rest of the transaction. `undefined` when none matches.
 *
 * A match depends on the fields the invite has, compared case-insensitively:
 *
 * - **Email-only invite** → the signup provides the same email.
 * - **Username-only invite** → the signup provides the same username.
 * - **Both-field invite** → the signup provides both.
 *
 * Must run inside the same transaction as `query_invite_claim_unscoped`, which
 * makes find and claim atomic. A concurrent signup whose oldest match is the
 * same invite waits here until this transaction ends. After a commit it gets
 * the next unclaimed invite that matches it, or `undefined`, and after a
 * rollback it gets this one.
 *
 * @param deps - query dependencies — `deps.db` MUST be a transaction
 * @param email - the signup's email, or `null` when it provides none
 * @param username - the signup's username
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
 * Claim an invite for an account.
 *
 * `_unscoped`: the SQL checks only that the invite is unclaimed, not that the
 * account's email or username matches it. Take `invite_id` from
 * `query_invite_find_unclaimed_match_for_update` in the same transaction, or a
 * caller can claim any unclaimed invite.
 *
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
 * A page of invites with their creator and claimer names, newest first
 * (`db/find_page.ts`). It lists claimed invites too: they are kept as the record
 * of who signed up through which. Twin of the Rust
 * `query_invite_find_all_with_usernames`.
 *
 * @param deps - query dependencies
 * @param limit - the most invites the page holds
 * @param after - the position to read after, `null` for the first page
 */
export const query_invite_find_all_with_usernames = async (
	deps: QueryDeps,
	limit: number,
	after: FindPagePosition | null
): Promise<FindPage<InviteWithUsernamesJson>> => {
	const rows = await deps.db.query<InviteWithUsernamesJson & FindPageRow>(
		`SELECT ${qualify_columns(INVITE_COLUMNS, 'i', invite_expr('i'))},
			act.name AS created_by_username,
			a.username AS claimed_by_username,
			${find_page_micros_sql('i')} AS page_micros
		 FROM invite i
		 LEFT JOIN actor act ON act.id = i.created_by
		 LEFT JOIN account a ON a.id = i.claimed_by
		 ${after ? `WHERE ${find_page_after_sql('i', 2, 3, 'uuid')}` : ''}
		 ORDER BY ${find_page_order_sql('i')}
		 LIMIT $1`,
		after ? [limit + 1, after.micros, after.id] : [limit + 1]
	);
	return to_find_page(
		rows,
		limit,
		({ page_micros: _, ...invite }) => invite,
		INVITE_FIND_CURSOR_GRAMMAR.tags[0]!
	);
};

/**
 * Delete an unclaimed invite.
 *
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
 * invite cascade of an account delete or purge, and of a revoked `admin`.
 *
 * An invite records no authority, so one outliving its issuer's account or
 * `admin` would still admit a signup. Deleting is how an invite is revoked
 * (`query_invite_delete_unclaimed`), so a voided invite answers a signup as a
 * revoked or unknown one does, and an undelete has nothing to bring back. A
 * claimed invite stays, as the record of the signup it admitted. Twin of the
 * Rust `query_invite_delete_unclaimed_by_creators`.
 *
 * @returns the ids of the deleted invites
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
