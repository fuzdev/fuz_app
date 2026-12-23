import './assert_dev_env.ts';

/**
 * Factories that write auth rows to a real database, for query-level tests. For
 * in-memory entities, use `testing/entities.ts`.
 *
 * For an account with an API token, a signed session cookie and role grants, use
 * `bootstrap_test_keeper` (the keeper) or `create_test_account_with_credentials` (any
 * other account) from `testing/app_server.ts`.
 *
 * @module
 */

import {
	query_create_account_with_actor,
	query_actor_by_id,
	query_actor_soft_delete
} from '../auth/account_queries.ts';
import { query_create_role_grant } from '../auth/role_grant_queries.ts';
import type { Account, Actor, CreateRoleGrantInput, RoleGrant } from '../auth/account_schema.ts';
import type { Db } from '../db/db.ts';
import { assert_username_not_email_shaped } from '../primitive_schemas.ts';

export interface TestAccountWithActor {
	account: Account;
	actor: Actor;
}

/**
 * Insert an account and its actor, both named `username` lowercased, as the
 * `account_username_lowercase` CHECK requires.
 *
 * @param options.password_hash - stored as given; the default, `'hash'`, is no Argon2 hash,
 *   so pass a real one to test a password
 * @throws Error when the username holds an `@` (`assert_username_not_email_shaped`)
 */
export const create_test_account_with_actor = async (
	db: Db,
	options: { username: string; password_hash?: string }
): Promise<TestAccountWithActor> => {
	assert_username_not_email_shaped(options.username);
	return query_create_account_with_actor(
		{ db },
		{ username: options.username.toLowerCase(), password_hash: options.password_hash ?? 'hash' }
	);
};

/**
 * Write a role grant straight to the database through `query_create_role_grant`,
 * without the offer and accept flow, its audit rows, or its notifications. When the
 * actor already holds an active grant of the role and scope, returns that one unchanged.
 *
 * For query-level tests of revoke or isolation. A test of the consent flow, or one that
 * runs against a spawned backend, grants through `role_grant_offer_and_accept`
 * (`testing/role_grant_helpers.ts`), which goes over the wire as production does.
 */
export const create_test_role_grant_direct = async (
	db: Db,
	input: CreateRoleGrantInput
): Promise<RoleGrant> => query_create_role_grant({ db }, input);

/**
 * Add another actor to an existing account, so that the account's actors list in insert
 * order, even when all are seeded in one transaction.
 *
 * `query_actors_by_account` lists actors by `created_at`, then by id, and the column's
 * `NOW()` default is fixed for a transaction, so actors that `query_create_actor` adds
 * in one tie and list in a random order. This one's `created_at` is the wall clock
 * (`clock_timestamp()`), or a microsecond past the account's newest actor when the
 * clock hasn't passed that one.
 *
 * The Rust reset seeds its extra actors with `query_create_actor_with_clock_timestamp`,
 * which reads the clock alone.
 *
 * @param db - the database, or the transaction the account was seeded in
 */
export const create_test_extra_actor = async (
	db: Db,
	account_id: string,
	name: string
): Promise<Actor> => {
	// two steps: the actor projection's timestamp expression is private to
	// `account_queries.ts`, so the row is read back through `query_actor_by_id`
	const inserted = await db.query_one<{ id: string }>(
		// PGlite's clock ticks in milliseconds, so two inserts can read one value
		`INSERT INTO actor (account_id, name, created_at)
		 SELECT $1::uuid, $2::text, GREATEST(clock_timestamp(), MAX(created_at) + INTERVAL '1 microsecond')
		 FROM actor WHERE account_id = $1::uuid
		 RETURNING id`,
		[account_id, name]
	);
	if (!inserted) throw new Error('create_test_extra_actor: INSERT returned no row');
	const actor = await query_actor_by_id({ db }, inserted.id);
	if (!actor) throw new Error('create_test_extra_actor: inserted actor not found');
	return actor;
};

/**
 * Tombstone one actor and leave its account as it is, through the production
 * `query_actor_soft_delete`. Returns `false` when the actor is gone or already tombstoned.
 *
 * With the account live this breaks the `actor_tombstone_disagrees_with_account` invariant,
 * so a test that `describe_db` or `create_test_app` checks fails when it finishes, unless
 * its `exclude_db_invariants` covers that invariant.
 */
export const soft_delete_test_actor = async (db: Db, actor_id: string): Promise<boolean> =>
	query_actor_soft_delete({ db }, actor_id, null);

/**
 * Insert an `auth_session` row expiring `expires_in_seconds` after the
 * database's `NOW()` — negative for a session already expired. For tests
 * that need a session of a given lifetime, past or future, which
 * `query_create_session` (always a full `AUTH_SESSION_LIFETIME_MS`) can't
 * write. The same statement as the Rust `_testing_mint_session`.
 *
 * @param token_hash - the session's id, the token's hash (`hash_session_token`)
 */
export const create_test_session_row = async (
	db: Db,
	token_hash: string,
	account_id: string,
	expires_in_seconds: number
): Promise<void> => {
	await db.query(
		`INSERT INTO auth_session (id, account_id, expires_at)
		 VALUES ($1, $2, NOW() + ($3::double precision * INTERVAL '1 second'))`,
		[token_hash, account_id, expires_in_seconds]
	);
};
