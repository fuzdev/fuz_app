/**
 * Tests for backend_account_queries.ts - Account and actor CRUD.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import { pg_error_code } from '#lib/db/pg_error.ts';

import {
	query_create_account,
	query_account_by_id,
	query_account_by_username,
	query_account_by_email,
	query_account_with_password_hash,
	query_account_summary,
	query_update_account_password,
	query_account_soft_delete,
	query_account_undelete,
	query_actor_soft_delete,
	query_actor_undelete,
	query_purge_account,
	query_account_has_any,
	query_create_actor,
	query_actor_by_id,
	query_create_account_with_actor,
	query_admin_account_list
} from '#lib/auth/account_queries.ts';

import type { Db } from '#lib/db/db.ts';

import { describe_db } from '../db_fixture.ts';

/** The stored hash, read past every account query — none of them but the login lookup returns it. */
const read_password_hash = async (db: Db, id: string): Promise<string | undefined> =>
	(
		await db.query_one<{ password_hash: string }>(
			'SELECT password_hash FROM account WHERE id = $1',
			[id]
		)
	)?.password_hash;

describe_db(
	'account queries',
	(get_db) => {
		describe('AccountQueries', () => {
			test('create returns an account with generated uuid', async () => {
				const db = get_db();
				const deps = { db };
				const account = await query_create_account(deps, {
					username: 'alice',
					password_hash: 'hash123'
				});
				assert.ok(account.id);
				assert.strictEqual(account.username, 'alice');
				assert.ok(!Object.hasOwn(account, 'password_hash'), 'the row returned omits the hash');
				assert.strictEqual(await read_password_hash(db, account.id), 'hash123');
				assert.strictEqual(account.email, null);
				assert.ok(account.created_at);
				assert.ok(account.updated_at);
			});

			test('create with email', async () => {
				const db = get_db();
				const deps = { db };
				const account = await query_create_account(deps, {
					username: 'bob',
					password_hash: 'hash456',
					email: 'bob@example.com'
				});
				assert.strictEqual(account.email, 'bob@example.com');
			});

			test('find_by_id returns the account', async () => {
				const db = get_db();
				const deps = { db };
				const created = await query_create_account(deps, {
					username: 'alice',
					password_hash: 'hash'
				});
				const found = await query_account_by_id(deps, created.id);
				assert.ok(found);
				assert.strictEqual(found.username, 'alice');
			});

			test('find_by_id returns undefined for missing id', async () => {
				const db = get_db();
				const deps = { db };
				const found = await query_account_by_id(deps, '00000000-0000-0000-0000-000000000099');
				assert.strictEqual(found, undefined);
			});

			test('find_by_username returns the account', async () => {
				const db = get_db();
				const deps = { db };
				await query_create_account(deps, { username: 'charlie', password_hash: 'hash' });
				const found = await query_account_by_username(deps, 'charlie');
				assert.ok(found);
				assert.strictEqual(found.username, 'charlie');
			});

			test('find_by_username returns undefined for missing username', async () => {
				const db = get_db();
				const deps = { db };
				const found = await query_account_by_username(deps, 'nonexistent');
				assert.strictEqual(found, undefined);
			});

			test('find_by_email is case-insensitive', async () => {
				const db = get_db();
				const deps = { db };
				await query_create_account(deps, {
					username: 'dave',
					password_hash: 'hash',
					email: 'Dave@Example.COM'
				});
				const found = await query_account_by_email(deps, 'dave@example.com');
				assert.ok(found);
				assert.strictEqual(found.username, 'dave');
			});

			test('update_password changes the hash when expected_hash matches', async () => {
				const db = get_db();
				const deps = { db };
				const account = await query_create_account(deps, {
					username: 'eve',
					password_hash: 'old_hash'
				});
				const updated = await query_update_account_password(
					deps,
					account.id,
					'new_hash',
					null,
					'old_hash'
				);
				assert.strictEqual(updated, true);
				assert.strictEqual(await read_password_hash(db, account.id), 'new_hash');
			});

			test('update_password refuses when expected_hash is stale (verify-write atomic)', async () => {
				const db = get_db();
				const deps = { db };
				const account = await query_create_account(deps, {
					username: 'eve_race',
					password_hash: 'current_hash'
				});
				// Caller computed `expected_hash` from a stale read of the account.
				const updated = await query_update_account_password(
					deps,
					account.id,
					'attacker_hash',
					null,
					'wrong_hash'
				);
				assert.strictEqual(updated, false, 'mismatched expected_hash must not update');
				assert.strictEqual(
					await read_password_hash(db, account.id),
					'current_hash',
					'password_hash must remain unchanged'
				);
			});

			test('update_password refuses a tombstoned account, its hash unchanged', async () => {
				const db = get_db();
				const deps = { db };
				const { account, actor } = await query_create_account_with_actor(deps, {
					username: 'eve_deleted',
					password_hash: 'current_hash'
				});
				assert.ok(await query_account_soft_delete(deps, account.id, actor.id));
				// the hash the authorization verified still matches; only the tombstone refuses
				const updated = await query_update_account_password(
					deps,
					account.id,
					'new_hash',
					null,
					'current_hash'
				);
				assert.strictEqual(updated, false, 'a deleted account must not update');
				// read past the live-account lookups, which skip a tombstone
				const rows = await db.query<{ password_hash: string }>(
					'SELECT password_hash FROM account WHERE id = $1',
					[account.id]
				);
				assert.deepStrictEqual(
					rows.map((row) => row.password_hash),
					['current_hash'],
					'password_hash must remain unchanged'
				);
			});

			test('soft-delete tombstones the account; auth lookup excludes it, purge removes it', async () => {
				const db = get_db();
				const deps = { db };
				const { account, actor } = await query_create_account_with_actor(deps, {
					username: 'frank',
					password_hash: 'hash',
					email: 'frank@example.com'
				});

				// Soft-delete records the deleter + returns the identity snapshot.
				const snapshot = await query_account_soft_delete(deps, account.id, actor.id);
				assert.deepStrictEqual(snapshot, { username: 'frank', email: 'frank@example.com' });
				const tombstone = await db.query_one<{ deleted_by: string | null }>(
					`SELECT deleted_by FROM account WHERE id = $1`,
					[account.id]
				);
				assert.strictEqual(tombstone?.deleted_by, actor.id);
				// Auth-resolution lookup excludes the tombstoned account...
				assert.strictEqual(await query_account_by_id(deps, account.id), undefined);
				// ...but the row survives (username stays reserved via the
				// unconditional unique index — by_username still finds it).
				assert.ok(await query_account_by_username(deps, 'frank'));
				// Soft-delete is idempotent: a second call flips nothing.
				assert.strictEqual(await query_account_soft_delete(deps, account.id, actor.id), undefined);
				// Actor soft-delete flips once, then no-ops.
				assert.strictEqual(await query_actor_soft_delete(deps, actor.id, actor.id), true);
				assert.strictEqual(await query_actor_soft_delete(deps, actor.id, actor.id), false);

				// Purge hard-removes the (soft-deleted) row and returns the snapshot.
				const purged = await query_purge_account(deps, account.id);
				assert.deepStrictEqual(purged, { username: 'frank', email: 'frank@example.com' });
				assert.strictEqual(await query_account_by_username(deps, 'frank'), undefined);
			});

			test('purge returns undefined for missing account', async () => {
				const db = get_db();
				const deps = { db };
				const purged = await query_purge_account(deps, '00000000-0000-0000-0000-000000000099');
				assert.strictEqual(purged, undefined);
			});

			test('undelete clears the tombstone on account + actor; auth lookup finds it again', async () => {
				const db = get_db();
				const deps = { db };
				const { account, actor } = await query_create_account_with_actor(deps, {
					username: 'grace',
					password_hash: 'hash',
					email: 'grace@example.com'
				});

				// Tombstone the account + actor, then reactivate.
				await query_account_soft_delete(deps, account.id, actor.id);
				assert.strictEqual(await query_actor_soft_delete(deps, actor.id, actor.id), true);
				assert.strictEqual(await query_account_by_id(deps, account.id), undefined);

				// Undelete returns the identity snapshot and clears deleted_at/deleted_by.
				const snapshot = await query_account_undelete(deps, account.id);
				assert.deepStrictEqual(snapshot, { username: 'grace', email: 'grace@example.com' });
				const row = await db.query_one<{ deleted_at: string | null; deleted_by: string | null }>(
					`SELECT deleted_at, deleted_by FROM account WHERE id = $1`,
					[account.id]
				);
				assert.strictEqual(row?.deleted_at, null);
				assert.strictEqual(row?.deleted_by, null);
				// Auth-resolution lookup finds the reactivated account again.
				assert.ok(await query_account_by_id(deps, account.id));

				// Actor undelete flips the tombstoned actor back, then no-ops.
				assert.strictEqual(await query_actor_undelete(deps, actor.id), true);
				assert.strictEqual(await query_actor_undelete(deps, actor.id), false);
				const actor_row = await db.query_one<{ deleted_at: string | null }>(
					`SELECT deleted_at FROM actor WHERE id = $1`,
					[actor.id]
				);
				assert.strictEqual(actor_row?.deleted_at, null);

				// Undelete is a no-op on an already-active account.
				assert.strictEqual(await query_account_undelete(deps, account.id), undefined);
			});

			test('has_any returns false when empty', async () => {
				const db = get_db();
				const deps = { db };
				assert.strictEqual(await query_account_has_any(deps), false);
			});

			test('has_any returns true after creating an account', async () => {
				const db = get_db();
				const deps = { db };
				await query_create_account(deps, { username: 'grace', password_hash: 'hash' });
				assert.strictEqual(await query_account_has_any(deps), true);
			});

			test('with_password_hash finds by username, case-insensitively', async () => {
				const db = get_db();
				const deps = { db };
				const created = await query_create_account(deps, {
					username: 'alice',
					password_hash: 'hash'
				});
				for (const input of ['alice', 'ALICE', 'Alice']) {
					const found = await query_account_with_password_hash(deps, input);
					assert.deepStrictEqual(
						found,
						{ id: created.id, username: 'alice', password_hash: 'hash' },
						input
					);
				}
			});

			test('with_password_hash finds by email, case-insensitively', async () => {
				const db = get_db();
				const deps = { db };
				await query_create_account(deps, {
					username: 'carol',
					password_hash: 'hash',
					email: 'Carol@School.Edu'
				});
				for (const input of ['carol@school.edu', 'Carol@School.Edu', 'CAROL@SCHOOL.EDU']) {
					const found = await query_account_with_password_hash(deps, input);
					assert.ok(found, input);
					assert.strictEqual(found.username, 'carol');
				}
			});

			test('with_password_hash returns exactly id, username and password_hash', async () => {
				const db = get_db();
				const deps = { db };
				await query_create_account(deps, {
					username: 'bob',
					password_hash: 'hash',
					email: 'bob@school.edu'
				});
				const found = await query_account_with_password_hash(deps, 'bob@school.edu');
				assert.ok(found);
				assert.deepStrictEqual(Object.keys(found).sort(), ['id', 'password_hash', 'username']);
			});

			test('with_password_hash returns undefined when not found', async () => {
				const db = get_db();
				const deps = { db };
				const found = await query_account_with_password_hash(deps, 'nobody@nowhere.com');
				assert.strictEqual(found, undefined);
			});

			test('with_password_hash excludes a tombstoned account, by username and by email', async () => {
				const db = get_db();
				const deps = { db };
				const { account, actor } = await query_create_account_with_actor(deps, {
					username: 'tomb',
					password_hash: 'hash',
					email: 'tomb@example.com'
				});
				assert.ok(await query_account_with_password_hash(deps, 'tomb'));
				assert.ok(await query_account_soft_delete(deps, account.id, actor.id));
				assert.strictEqual(await query_account_with_password_hash(deps, 'tomb'), undefined);
				assert.strictEqual(
					await query_account_with_password_hash(deps, 'tomb@example.com'),
					undefined
				);
			});

			test('no account read but the login lookup returns the password hash', async () => {
				const db = get_db();
				const deps = { db };
				const { account } = await query_create_account_with_actor(deps, {
					username: 'hashless',
					password_hash: 'secret_hash',
					email: 'hashless@example.com'
				});
				const created = await query_create_account(deps, {
					username: 'hashless_two',
					password_hash: 'secret_hash'
				});
				const by_id = await query_account_by_id(deps, account.id);
				assert.ok(by_id);
				assert.deepStrictEqual(Object.keys(by_id).sort(), ['id', 'username']);
				const summary = await query_account_summary(deps, account.id);
				assert.ok(summary);
				assert.deepStrictEqual(Object.keys(summary).sort(), [
					'created_at',
					'email',
					'email_verified',
					'id',
					'username'
				]);
				const by_username = await query_account_by_username(deps, 'hashless');
				const by_email = await query_account_by_email(deps, 'hashless@example.com');
				const listed = await query_admin_account_list(deps);
				const rows: Array<[string, object | undefined]> = [
					['query_create_account_with_actor', account],
					['query_create_account', created],
					['query_account_by_username', by_username],
					['query_account_by_email', by_email],
					...listed.map((entry): [string, object] => ['query_admin_account_list', entry.account])
				];
				for (const [name, row] of rows) {
					assert.ok(row, name);
					assert.ok(!Object.hasOwn(row, 'password_hash'), name);
				}
			});

			test('summary reads a live account and skips a tombstoned one', async () => {
				const db = get_db();
				const deps = { db };
				const { account, actor } = await query_create_account_with_actor(deps, {
					username: 'summarized',
					password_hash: 'hash',
					email: 'summarized@example.com'
				});
				const summary = await query_account_summary(deps, account.id);
				assert.deepStrictEqual(summary, {
					id: account.id,
					username: 'summarized',
					email: 'summarized@example.com',
					email_verified: false,
					created_at: account.created_at
				});
				assert.ok(await query_account_soft_delete(deps, account.id, actor.id));
				assert.strictEqual(await query_account_summary(deps, account.id), undefined);
			});

			test('rejects duplicate emails (case-insensitive)', async () => {
				const db = get_db();
				const deps = { db };
				await query_create_account(deps, {
					username: 'first',
					password_hash: 'hash',
					email: 'dupe@example.com'
				});
				const err = await assert_rejects(() =>
					query_create_account(deps, {
						username: 'second',
						password_hash: 'hash',
						email: 'DUPE@Example.COM'
					})
				);
				assert.ok(err.message.includes('unique') || err.message.includes('duplicate'));
			});

			test('rejects duplicate usernames', async () => {
				const db = get_db();
				const deps = { db };
				await query_create_account(deps, { username: 'heidi', password_hash: 'hash' });
				const err = await assert_rejects(() =>
					query_create_account(deps, { username: 'heidi', password_hash: 'hash2' })
				);
				assert.ok(err.message.includes('unique') || err.message.includes('duplicate'));
			});

			test('find_by_username is case-insensitive', async () => {
				const db = get_db();
				const deps = { db };
				await query_create_account(deps, { username: 'charlie', password_hash: 'hash' });
				const found = await query_account_by_username(deps, 'Charlie');
				assert.ok(found);
				assert.strictEqual(found.username, 'charlie');
			});

			test('rejects a username that is not lowercase (account_username_lowercase)', async () => {
				const db = get_db();
				const deps = { db };
				await query_create_account(deps, { username: 'heidi', password_hash: 'hash' });
				// the CHECK refuses the case before the case-insensitive unique index is reached
				for (const username of ['HEIDI', 'Ivan']) {
					const err = await assert_rejects(() =>
						query_create_account(deps, { username, password_hash: 'hash2' })
					);
					assert.strictEqual(pg_error_code(err), '23514', username);
					assert.include(err.message, 'account_username_lowercase', username);
				}
			});

			test('update_password with non-null updated_by sets the column', async () => {
				const db = get_db();
				const deps = { db };
				const account = await query_create_account(deps, {
					username: 'pw_actor',
					password_hash: 'old_hash'
				});
				const actor_account = await query_create_account(deps, {
					username: 'the_actor',
					password_hash: 'actor_hash'
				});
				await query_update_account_password(
					deps,
					account.id,
					'new_hash',
					actor_account.id,
					'old_hash'
				);
				assert.strictEqual(await read_password_hash(db, account.id), 'new_hash');
				const updated = await query_account_by_username(deps, 'pw_actor');
				assert.ok(updated);
				assert.strictEqual(updated.updated_by, actor_account.id);
			});
		});

		describe('ActorQueries', () => {
			test('create returns an actor linked to the account', async () => {
				const db = get_db();
				const deps = { db };
				const account = await query_create_account(deps, {
					username: 'alice',
					password_hash: 'hash'
				});
				const actor = await query_create_actor(deps, account.id, 'alice');
				assert.ok(actor.id);
				assert.strictEqual(actor.account_id, account.id);
				assert.strictEqual(actor.name, 'alice');
			});

			test('find_by_id returns the actor', async () => {
				const db = get_db();
				const deps = { db };
				const account = await query_create_account(deps, {
					username: 'charlie',
					password_hash: 'hash'
				});
				const actor = await query_create_actor(deps, account.id, 'charlie');
				const found = await query_actor_by_id(deps, actor.id);
				assert.ok(found);
				assert.strictEqual(found.name, 'charlie');
			});

			test('actor is cascade deleted with account', async () => {
				const db = get_db();
				const deps = { db };
				const account = await query_create_account(deps, {
					username: 'dave',
					password_hash: 'hash'
				});
				const actor = await query_create_actor(deps, account.id, 'dave');
				await query_purge_account(deps, account.id);
				const found = await query_actor_by_id(deps, actor.id);
				assert.strictEqual(found, undefined);
			});
		});

		describe('create_account_with_actor', () => {
			test('creates both account and actor', async () => {
				const db = get_db();
				const deps = { db };
				const { account, actor } = await query_create_account_with_actor(deps, {
					username: 'alice',
					password_hash: 'hash'
				});
				assert.ok(account.id);
				assert.ok(actor.id);
				assert.strictEqual(actor.account_id, account.id);
				assert.strictEqual(actor.name, 'alice');
			});
		});

		// Rows written in one transaction share `created_at` (`NOW()` is the
		// transaction's start), so the listing's order rests on its tiebreak keys —
		// data keys (`username`, `name`, `role`), never the random `id` alone,
		// which differs between two backends holding the same rows. Each row's key
		// order is the reverse of its id and insertion order, so a tiebreak on
		// either shows. The keys are plain lowercase, so a bytewise and a locale
		// collation order them alike. The Rust spine's
		// `fuz_auth` `admin_lists` suite seeds the same rows and asserts the same
		// order.
		describe('query_admin_account_list ordering', () => {
			const ACCOUNT_1 = '00000000-0000-4000-8000-000000000001';
			const ACCOUNT_2 = '00000000-0000-4000-8000-000000000002';
			const ACTOR_1 = '00000000-0000-4000-8000-000000000011';
			const ACTOR_2 = '00000000-0000-4000-8000-000000000012';
			const GRANT_1 = '00000000-0000-4000-8000-000000000021';
			const GRANT_2 = '00000000-0000-4000-8000-000000000022';
			const GRANT_3 = '00000000-0000-4000-8000-000000000023';
			const OFFER_1 = '00000000-0000-4000-8000-000000000031';
			const OFFER_2 = '00000000-0000-4000-8000-000000000032';
			const OFFER_3 = '00000000-0000-4000-8000-000000000033';
			const SCOPE_1 = '00000000-0000-4000-8000-000000000041';
			const SCOPE_2 = '00000000-0000-4000-8000-000000000042';

			test('rows sharing created_at list by username, name and role', async () => {
				const db = get_db();
				await db.transaction(async (tx) => {
					await tx.query(
						`INSERT INTO account (id, username, password_hash) VALUES ($1, 'tie_b', 'x'), ($2, 'tie_a', 'x')`,
						[ACCOUNT_1, ACCOUNT_2]
					);
					await tx.query(
						`INSERT INTO actor (id, account_id, name) VALUES ($1, $3, 'second'), ($2, $3, 'first')`,
						[ACTOR_1, ACTOR_2, ACCOUNT_2]
					);
					await tx.query(
						`INSERT INTO role_grant (id, actor_id, role)
					 VALUES ($1, $4, 'role_c'), ($2, $4, 'role_b'), ($3, $4, 'role_a')`,
						[GRANT_1, GRANT_2, GRANT_3, ACTOR_2]
					);
					// one `expires_at`, so the offers order on `role`, then `scope_id`
					await tx.query(
						`INSERT INTO role_grant_offer (id, from_actor_id, to_account_id, role, scope_kind, scope_id, expires_at)
					 VALUES ($1, $4, $5, 'role_b', 'space', $7, $6),
					        ($2, $4, $5, 'role_b', 'space', $8, $6),
					        ($3, $4, $5, 'role_a', NULL, NULL, $6)`,
						[
							OFFER_1,
							OFFER_2,
							OFFER_3,
							ACTOR_1,
							ACCOUNT_2,
							'2999-01-01T00:00:00Z',
							SCOPE_2,
							SCOPE_1
						]
					);
				});
				const entries = await query_admin_account_list({ db });
				assert.deepStrictEqual(
					entries.map((e) => e.account.username),
					['tie_a', 'tie_b']
				);
				const [entry] = entries;
				assert.strictEqual(entry!.actor?.name, 'first', 'the oldest actor, by name on a tie');
				assert.deepStrictEqual(
					entry!.role_grants.map((g) => g.role),
					['role_a', 'role_b', 'role_c']
				);
				assert.deepStrictEqual(
					entry!.pending_offers.map((o) => o.id),
					[OFFER_3, OFFER_2, OFFER_1],
					'pending offers by role, then scope_id'
				);
			});
		});
	},
	{
		exclude_db_invariants: {
			actor_tombstone_disagrees_with_account:
				'a test tombstones an actor or account by query, without the account delete that tombstones both'
		}
	}
);
