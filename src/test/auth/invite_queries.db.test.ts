/**
 * Tests for invite_queries.ts — invite CRUD and constraint enforcement.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	query_create_invite,
	query_invite_find_unclaimed_match_for_update,
	query_invite_claim_unscoped,
	query_invite_find_all_with_usernames,
	query_invite_delete_unclaimed,
	query_invite_delete_unclaimed_by_creators,
	InviteDuplicateError,
	InviteIssuerNotActiveError
} from '#lib/auth/invite_queries.ts';
import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import { parse_find_page_cursor } from '#lib/db/find_page.ts';
import { INVITE_FIND_CURSOR_GRAMMAR, type Invite } from '#lib/auth/invite_schema.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';
import { soft_delete_test_actor } from '#lib/testing/db_entities.ts';

import { describe_db } from '../db_fixture.ts';

/** Every invite, on one page as large as a page goes. */
const find_invites = async (deps: QueryDeps) =>
	(await query_invite_find_all_with_usernames(deps, 200, null)).rows;

/**
 * Wraps `query_invite_find_unclaimed_match_for_update` in a transaction
 * — `FOR UPDATE` requires running inside one, and exercising the matching
 * logic at the unit level shouldn't require boilerplate at every call site.
 */
const find_for_update = (
	deps: QueryDeps,
	email: string | null,
	username: string
): Promise<Invite | undefined> =>
	deps.db.transaction((tx) =>
		query_invite_find_unclaimed_match_for_update({ db: tx }, email, username)
	);

/** An active issuer for an invite: `query_create_invite` refuses any other. */
const create_issuer = async (deps: QueryDeps): Promise<Uuid> =>
	(
		await query_create_account_with_actor(deps, {
			username: 'invite_issuer',
			password_hash: 'hash'
		})
	).actor.id;

describe_db(
	'InviteQueries',
	(get_db) => {
		describe('create', () => {
			test('creates invite with email only', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				const invite = await query_create_invite(deps, {
					email: 'alice@example.com',
					created_by
				});
				assert.ok(invite.id);
				assert.strictEqual(invite.email, 'alice@example.com');
				assert.strictEqual(invite.username, null);
				assert.strictEqual(invite.claimed_by, null);
				assert.strictEqual(invite.claimed_at, null);
				assert.ok(invite.created_at);
				assert.strictEqual(invite.created_by, created_by);
			});

			test('creates invite with username only', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				const invite = await query_create_invite(deps, { username: 'bob', created_by });
				assert.strictEqual(invite.email, null);
				assert.strictEqual(invite.username, 'bob');
			});

			test('creates invite with both email and username', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				const invite = await query_create_invite(deps, {
					email: 'carol@example.com',
					username: 'carol',
					created_by
				});
				assert.strictEqual(invite.email, 'carol@example.com');
				assert.strictEqual(invite.username, 'carol');
			});

			test('fails with CHECK constraint when both email and username are null', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				const err = await assert_rejects(() =>
					query_create_invite(deps, { email: null, username: null, created_by })
				);
				assert.ok(
					err.message.includes('invite_has_identifier') || err.message.includes('check'),
					`unexpected error: ${err.message}`
				);
			});

			test('records created_by when provided', async () => {
				const db = get_db();
				const deps = { db };
				const { actor } = await query_create_account_with_actor(deps, {
					username: 'admin',
					password_hash: 'hash'
				});
				const invite = await query_create_invite(deps, {
					email: 'dave@example.com',
					created_by: actor.id
				});
				assert.strictEqual(invite.created_by, actor.id);
			});
		});

		describe('issuer', () => {
			const assert_issuer_refused = async (deps: QueryDeps, created_by: Uuid): Promise<void> => {
				const err = await assert_rejects(() =>
					query_create_invite(deps, { username: 'refused_invitee', created_by })
				);
				assert.instanceOf(err, InviteIssuerNotActiveError);
				assert.strictEqual((await find_invites(deps)).length, 0);
			};

			test('refuses an actor that does not exist', async () => {
				await assert_issuer_refused({ db: get_db() }, create_uuid());
			});

			test('refuses a tombstoned actor of a live account', async () => {
				const db = get_db();
				const created_by = await create_issuer({ db });
				assert.ok(await soft_delete_test_actor(db, created_by));
				await assert_issuer_refused({ db }, created_by);
			});

			test('refuses an actor of a soft-deleted account', async () => {
				const db = get_db();
				const { account, actor } = await query_create_account_with_actor(
					{ db },
					{ username: 'invite_issuer', password_hash: 'hash' }
				);
				await db.query(`UPDATE account SET deleted_at = NOW() WHERE id = $1`, [account.id]);
				await assert_issuer_refused({ db }, actor.id);
			});
		});

		describe('find_unclaimed_match', () => {
			test('email-only invite matches when signup provides matching email', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { email: 'match@example.com', created_by });
				const found = await find_for_update(deps, 'match@example.com', 'anyuser');
				assert.ok(found);
				assert.strictEqual(found.email, 'match@example.com');
			});

			test('email-only invite does not match when signup provides only username', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { email: 'emailonly@example.com', created_by });
				const found = await find_for_update(deps, null, 'emailonly');
				assert.strictEqual(found, undefined);
			});

			test('username-only invite matches on username', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { username: 'onlyuser', created_by });
				const found = await find_for_update(deps, null, 'onlyuser');
				assert.ok(found);
				assert.strictEqual(found.username, 'onlyuser');
			});

			test('username-only invite does not match on email alone', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { username: 'useronly', created_by });
				// Signup provides email but the invite is username-only — should not match
				const found = await find_for_update(deps, 'useronly@example.com', 'nomatch');
				assert.strictEqual(found, undefined);
			});

			test('both-field invite matches when both match', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, {
					email: 'both@example.com',
					username: 'bothuser',
					created_by
				});
				const found = await find_for_update(deps, 'both@example.com', 'bothuser');
				assert.ok(found);
				assert.strictEqual(found.email, 'both@example.com');
				assert.strictEqual(found.username, 'bothuser');
			});

			test('both-field invite rejects when only email matches', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, {
					email: 'strict@example.com',
					username: 'strictuser',
					created_by
				});
				const found = await find_for_update(deps, 'strict@example.com', 'wronguser');
				assert.strictEqual(found, undefined);
			});

			test('both-field invite rejects when only username matches', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, {
					email: 'strict2@example.com',
					username: 'strictuser2',
					created_by
				});
				const found = await find_for_update(deps, 'wrong@example.com', 'strictuser2');
				assert.strictEqual(found, undefined);
			});

			test('both-field invite rejects when signup has no email', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, {
					email: 'need@example.com',
					username: 'needboth',
					created_by
				});
				const found = await find_for_update(deps, null, 'needboth');
				assert.strictEqual(found, undefined);
			});

			test('email-only invite matches case-insensitively', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { email: 'Alice@Example.COM', created_by });
				const found = await find_for_update(deps, 'alice@example.com', 'anyuser');
				assert.ok(found);
				assert.strictEqual(found.email, 'Alice@Example.COM');
			});

			test('username-only invite matches case-insensitively', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { username: 'Alice', created_by });
				const found = await find_for_update(deps, null, 'alice');
				assert.ok(found);
				assert.strictEqual(found.username, 'Alice');
			});

			test('username-only invite matches when signup also provides email', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { username: 'onlyuser2', created_by });
				const found = await find_for_update(deps, 'extra@example.com', 'onlyuser2');
				assert.ok(found);
				assert.strictEqual(found.username, 'onlyuser2');
			});

			test('multiple matching invites of different types returns a match', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				// Create email-only invite
				const email_invite = await query_create_invite(deps, {
					email: 'multi@example.com',
					created_by
				});
				// Create username-only invite
				const username_invite = await query_create_invite(deps, {
					username: 'multiuser',
					created_by
				});
				// Signup provides both — both branches match, one is returned
				const found = await find_for_update(deps, 'multi@example.com', 'multiuser');
				assert.ok(found);
				// Should return one of the two matching invites (ordered by created_at, id)
				const valid_ids = [email_invite.id, username_invite.id];
				assert.ok(
					valid_ids.includes(found.id),
					`expected one of ${valid_ids.join(', ')}, got ${found.id}`
				);
			});

			test('both-field invite matches case-insensitively', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, {
					email: 'Both@Example.COM',
					username: 'BothUser',
					created_by
				});
				const found = await find_for_update(deps, 'both@example.com', 'bothuser');
				assert.ok(found);
				assert.strictEqual(found.email, 'Both@Example.COM');
				assert.strictEqual(found.username, 'BothUser');
			});

			test('returns undefined when neither matches', async () => {
				const deps = { db: get_db() };
				const found = await find_for_update(deps, 'no@match.com', 'nomatch');
				assert.strictEqual(found, undefined);
			});
		});

		describe('claim', () => {
			test('returns true and sets claimed_by and claimed_at', async () => {
				const db = get_db();
				const deps = { db };
				const created_by = await create_issuer(deps);
				const invite = await query_create_invite(deps, {
					email: 'claim@example.com',
					created_by
				});
				const { account } = await query_create_account_with_actor(deps, {
					username: 'claimer',
					password_hash: 'hash'
				});
				const result = await query_invite_claim_unscoped(deps, invite.id, account.id);
				assert.strictEqual(result, true);

				const all = await find_invites(deps);
				const claimed = all.find((i) => i.id === invite.id);
				assert.ok(claimed);
				assert.strictEqual(claimed.claimed_by, account.id);
				assert.ok(claimed.claimed_at);
			});

			test('returns false when invite is already claimed', async () => {
				const db = get_db();
				const deps = { db };
				const created_by = await create_issuer(deps);
				const invite = await query_create_invite(deps, {
					email: 'double@example.com',
					created_by
				});
				const { account: first } = await query_create_account_with_actor(deps, {
					username: 'first',
					password_hash: 'hash'
				});
				const { account: second } = await query_create_account_with_actor(deps, {
					username: 'second',
					password_hash: 'hash'
				});
				assert.strictEqual(await query_invite_claim_unscoped(deps, invite.id, first.id), true);
				assert.strictEqual(await query_invite_claim_unscoped(deps, invite.id, second.id), false);
				// verify original claimer is preserved
				const all = await find_invites(deps);
				const claimed = all.find((i) => i.id === invite.id);
				assert.ok(claimed);
				assert.strictEqual(claimed.claimed_by, first.id, 'original claimer should be preserved');
			});

			test('returns false for nonexistent invite', async () => {
				const db = get_db();
				const deps = { db };
				const { account } = await query_create_account_with_actor(deps, {
					username: 'claimer',
					password_hash: 'hash'
				});
				const result = await query_invite_claim_unscoped(
					deps,
					'00000000-0000-4000-8000-000000000099',
					account.id
				);
				assert.strictEqual(result, false);
			});

			test('does not enforce email/username scope — caller must filter via find_unclaimed_match', async () => {
				// `query_invite_claim_unscoped` accepts ANY (invite_id, account_id)
				// pair and writes claimed_by without checking that the account's
				// email or username matches the invite's. The production contract
				// is enforced one layer up, in `signup_routes.ts`, by calling
				// `find_for_update(email, username)` first.
				//
				// This test pins the unscoped behavior so any future caller —
				// or refactor that pushes the scope check down — surfaces here.
				// If the scope check IS pushed into the query, this test should
				// be inverted (expect false) and the `_unscoped` suffix dropped.
				//
				// Mirrors the `query_session_revoke_by_hash_unscoped` precedent.
				const db = get_db();
				const deps = { db };
				const created_by = await create_issuer(deps);
				const invite = await query_create_invite(deps, {
					email: 'alice@example.com',
					created_by
				});
				const { account: bob } = await query_create_account_with_actor(deps, {
					username: 'bob',
					password_hash: 'hash'
					// note: no email set — Bob's account has nothing to do with alice@example.com
				});

				const claimed = await query_invite_claim_unscoped(deps, invite.id, bob.id);
				assert.strictEqual(
					claimed,
					true,
					'query layer claims unconditionally — scope is the caller’s responsibility'
				);

				const all = await find_invites(deps);
				const row = all.find((i) => i.id === invite.id);
				assert.ok(row);
				assert.strictEqual(
					row.claimed_by,
					bob.id,
					'Bob ended up bound to alice@example.com invite'
				);
			});

			test('claimed invite is no longer matched by find_unclaimed_match_for_update', async () => {
				const db = get_db();
				const deps = { db };
				const created_by = await create_issuer(deps);
				const invite = await query_create_invite(deps, {
					email: 'gone@example.com',
					created_by
				});
				const { account } = await query_create_account_with_actor(deps, {
					username: 'claimer',
					password_hash: 'hash'
				});
				await query_invite_claim_unscoped(deps, invite.id, account.id);
				assert.strictEqual(await find_for_update(deps, 'gone@example.com', 'claimer'), undefined);
			});
		});

		describe('find_all_with_usernames', () => {
			test('returns empty array when no invites', async () => {
				const deps = { db: get_db() };
				const all = await find_invites(deps);
				assert.strictEqual(all.length, 0);
			});

			test('returns all invites', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { email: 'first@example.com', created_by });
				await query_create_invite(deps, { email: 'second@example.com', created_by });
				const all = await find_invites(deps);
				assert.strictEqual(all.length, 2);
				const emails = new Set(all.map((i) => i.email));
				assert.ok(emails.has('first@example.com'));
				assert.ok(emails.has('second@example.com'));
			});
		});

		describe('delete_unclaimed', () => {
			test('deletes an unclaimed invite', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				const invite = await query_create_invite(deps, {
					email: 'delete@example.com',
					created_by
				});
				const deleted = await query_invite_delete_unclaimed(deps, invite.id);
				assert.strictEqual(deleted, true);
				const all = await find_invites(deps);
				assert.strictEqual(all.length, 0);
			});

			test('returns false for nonexistent id', async () => {
				const deps = { db: get_db() };
				const deleted = await query_invite_delete_unclaimed(
					deps,
					'00000000-0000-0000-0000-000000000099'
				);
				assert.strictEqual(deleted, false);
			});

			test('returns false for already-claimed invite', async () => {
				const db = get_db();
				const deps = { db };
				const created_by = await create_issuer(deps);
				const invite = await query_create_invite(deps, {
					email: 'nodelete@example.com',
					created_by
				});
				const { account } = await query_create_account_with_actor(deps, {
					username: 'claimer',
					password_hash: 'hash'
				});
				await query_invite_claim_unscoped(deps, invite.id, account.id);
				const deleted = await query_invite_delete_unclaimed(deps, invite.id);
				assert.strictEqual(deleted, false);
				// invite still exists
				const all = await find_invites(deps);
				assert.strictEqual(all.length, 1);
			});
		});

		describe('delete unclaimed by creators', () => {
			test('deletes the unclaimed invites the actors issued, and only those', async () => {
				const db = get_db();
				const deps = { db };
				const issuer = await query_create_account_with_actor(deps, {
					username: 'issuer',
					password_hash: 'hash'
				});
				const other = await query_create_account_with_actor(deps, {
					username: 'other_issuer',
					password_hash: 'hash'
				});
				const open = await query_create_invite(deps, {
					username: 'invitee_open',
					created_by: issuer.actor.id
				});
				const claimed = await query_create_invite(deps, {
					username: 'invitee_claimed',
					created_by: issuer.actor.id
				});
				const { account: claimer } = await query_create_account_with_actor(deps, {
					username: 'invitee_claimed',
					password_hash: 'hash'
				});
				await query_invite_claim_unscoped(deps, claimed.id, claimer.id);
				const others = await query_create_invite(deps, {
					username: 'invitee_other',
					created_by: other.actor.id
				});

				const deleted = await query_invite_delete_unclaimed_by_creators(deps, [issuer.actor.id]);
				assert.deepStrictEqual(deleted, [open.id]);
				const remaining = (await find_invites(deps)).map((i) => i.id).sort();
				assert.deepStrictEqual(remaining, [claimed.id, others.id].sort());
			});

			test('an empty actor list deletes nothing', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { username: 'invitee_kept', created_by });
				assert.deepStrictEqual(await query_invite_delete_unclaimed_by_creators(deps, []), []);
				assert.strictEqual((await find_invites(deps)).length, 1);
			});
		});

		describe('unique partial indexes', () => {
			test('a duplicate raises no error in the database', async () => {
				const db = get_db();
				const created_by = await create_issuer({ db });
				await query_create_invite({ db }, { username: 'dupuser', created_by });
				await query_create_invite({ db }, { email: 'dup@example.com', created_by });
				await db.transaction(async (tx) => {
					for (const duplicate of [{ username: 'DUPUSER' }, { email: 'DUP@example.com' }]) {
						const err = await assert_rejects(() =>
							query_create_invite({ db: tx }, { ...duplicate, created_by })
						);
						assert.instanceOf(err, InviteDuplicateError);
					}
					await query_create_invite({ db: tx }, { username: 'newuser', created_by });
				});
				assert.strictEqual((await find_invites({ db })).length, 3);
			});

			test('rejects duplicate unclaimed email (case-insensitive)', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { email: 'unique@example.com', created_by });
				const err = await assert_rejects(() =>
					query_create_invite(deps, { email: 'UNIQUE@Example.COM', created_by })
				);
				assert.instanceOf(err, InviteDuplicateError);
			});

			test('allows same email after first is claimed', async () => {
				const db = get_db();
				const deps = { db };
				const created_by = await create_issuer(deps);
				const first = await query_create_invite(deps, {
					email: 'reuse@example.com',
					created_by
				});
				const { account } = await query_create_account_with_actor(deps, {
					username: 'claimer',
					password_hash: 'hash'
				});
				await query_invite_claim_unscoped(deps, first.id, account.id);
				const second = await query_create_invite(deps, {
					email: 'reuse@example.com',
					created_by
				});
				assert.ok(second.id);
				assert.notStrictEqual(second.id, first.id);
			});

			test('rejects duplicate unclaimed username (case-insensitive)', async () => {
				const deps = { db: get_db() };
				const created_by = await create_issuer(deps);
				await query_create_invite(deps, { username: 'dupuser', created_by });
				const err = await assert_rejects(() =>
					query_create_invite(deps, { username: 'DUPUSER', created_by })
				);
				assert.instanceOf(err, InviteDuplicateError);
			});

			test('allows same username after first is claimed', async () => {
				const db = get_db();
				const deps = { db };
				const created_by = await create_issuer(deps);
				const first = await query_create_invite(deps, { username: 'reuseuser', created_by });
				const { account } = await query_create_account_with_actor(deps, {
					username: 'claimer',
					password_hash: 'hash'
				});
				await query_invite_claim_unscoped(deps, first.id, account.id);
				const second = await query_create_invite(deps, { username: 'reuseuser', created_by });
				assert.ok(second.id);
				assert.notStrictEqual(second.id, first.id);
			});
		});

		describe('find paging', () => {
			test('a walk over invites that share a created_at visits each once, by id', async () => {
				const db = get_db();
				const deps = { db };
				const created_by = await create_issuer(deps);
				for (let i = 0; i < 7; i++) {
					await query_create_invite(deps, { username: `walk_user_${i}`, created_by });
				}
				await db.query(`UPDATE invite SET created_at = '2026-01-01T00:00:00Z'`);
				const expected = (
					await db.query<{ id: string }>(`SELECT id FROM invite ORDER BY id DESC`)
				).map((r) => r.id);
				assert.strictEqual(expected.length, 7);

				for (const limit of [1, 2, 3, 7, 8]) {
					const seen: Array<string> = [];
					let cursor: string | null = null;
					for (let pages = 0; pages < 10; pages++) {
						const after =
							cursor === null
								? null
								: (parse_find_page_cursor(cursor, INVITE_FIND_CURSOR_GRAMMAR)?.position ?? null);
						assert.ok(cursor === null || after, 'a minted cursor parses');
						const page = await query_invite_find_all_with_usernames(deps, limit, after);
						assert.ok(page.rows.length <= limit);
						seen.push(...page.rows.map((i) => i.id));
						cursor = page.next_cursor;
						if (cursor === null) break;
					}
					assert.strictEqual(cursor, null, `limit ${limit}: the walk ends`);
					assert.deepEqual(seen, expected, `limit ${limit}`);
				}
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
