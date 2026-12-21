/**
 * Tests for backend_auth_session_queries.ts - Server-side session management.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';

import { query_purge_account } from '#lib/auth/account_queries.ts';
import {
	query_create_session,
	query_session_get_valid,
	query_session_revoke_by_hash_unscoped,
	query_session_revoke_for_account,
	query_session_revoke_all_for_account,
	query_session_list_for_account,
	query_session_list_all_active,
	query_session_enforce_limit,
	query_session_cleanup_expired,
	hash_session_token,
	generate_session_token,
	AUTH_SESSION_LIFETIME_MS
} from '#lib/auth/session_queries.ts';
import type { Db } from '#lib/db/db.ts';
import { parse_list_page_cursor } from '#lib/db/list_page.ts';
import { ADMIN_SESSION_LIST_CURSOR_GRAMMAR } from '#lib/auth/account_schema.ts';
import {
	create_test_account_with_actor,
	create_test_session_row
} from '#lib/testing/db_entities.ts';

import { describe_db } from '../db_fixture.ts';
import { PGLET_GAP_TAG } from '../db_tags.ts';

/** Per-test convenience: returns just the ids the assertions care about. */
const create_test_account = async (
	database: Db,
	username: string
): Promise<{ account_id: string; actor_id: string }> => {
	const { account, actor } = await create_test_account_with_actor(database, { username });
	return { account_id: account.id, actor_id: actor.id };
};

describe('hash_session_token', () => {
	test('produces a hex string', () => {
		const hash = hash_session_token('test_token');
		assert.match(hash, /^[0-9a-f]{64}$/);
	});

	test('is deterministic', () => {
		const hash1 = hash_session_token('same_token');
		const hash2 = hash_session_token('same_token');
		assert.strictEqual(hash1, hash2);
	});

	test('different tokens produce different hashes', () => {
		const hash1 = hash_session_token('token_a');
		const hash2 = hash_session_token('token_b');
		assert.notStrictEqual(hash1, hash2);
	});
});

describe('generate_session_token', () => {
	test('produces a non-empty string', () => {
		const token = generate_session_token();
		assert.ok(token.length > 0);
	});

	test('produces unique tokens', () => {
		const token1 = generate_session_token();
		const token2 = generate_session_token();
		assert.notStrictEqual(token1, token2);
	});

	test('uses base64url characters', () => {
		const token = generate_session_token();
		assert.match(token, /^[A-Za-z0-9_-]+$/);
	});

	test('has sufficient entropy (at least 32 bytes worth)', () => {
		const token = generate_session_token();
		// 32 random bytes = 43 base64url chars (without padding)
		assert.ok(token.length >= 43, `token too short: ${token.length} chars (need >= 43)`);
	});

	test('generates 100 unique tokens (PRNG sanity check)', () => {
		const tokens = new Set(Array.from({ length: 100 }, () => generate_session_token()));
		assert.strictEqual(tokens.size, 100, 'all 100 tokens should be unique');
	});

	test('does not contain colon (cookie format separator)', () => {
		// session_cookie.ts parses `identity:expires_at` via lastIndexOf(':').
		// If a session token contained ':', the cookie payload would misparse.
		// base64url excludes ':', but this invariant is worth asserting explicitly.
		for (let i = 0; i < 20; i++) {
			const token = generate_session_token();
			assert.ok(!token.includes(':'), `token should not contain colon: ${token}`);
		}
	});
});

describe_db('AuthSessionQueries', (get_db) => {
	test('a session expires a whole lifetime after its creation, on the database clock', async () => {
		const db = get_db();
		const { account_id } = await create_test_account(db, 'alice');
		const token_hash = hash_session_token(generate_session_token());
		await query_create_session({ db }, token_hash, account_id);
		const [row] = await db.query<{ lifetime_s: string | number }>(
			`SELECT EXTRACT(EPOCH FROM expires_at - created_at) AS lifetime_s
			 FROM auth_session WHERE id = $1`,
			[token_hash]
		);
		assert.ok(row);
		assert.strictEqual(Number(row.lifetime_s), AUTH_SESSION_LIFETIME_MS / 1000);
	});

	test(
		'the lifetime is elapsed time, whatever the session time zone and its DST shifts',
		{ tags: [PGLET_GAP_TAG] },
		async (ctx) => {
			const db = get_db();
			const [version] = await db.query<{ version: string }>(`SELECT version() AS version`);
			if (version!.version.includes('(pglet)')) {
				ctx.skip('pglet has no time zone but UTC, where a day is always 24 hours');
			}
			const { account_id } = await create_test_account(db, 'alice');
			const token_hash = hash_session_token(generate_session_token());
			const [row] = await db.transaction(async (tx) => {
				const [today] = await tx.query<{ doy: number }>(
					`SELECT EXTRACT(DOY FROM NOW() AT TIME ZONE 'UTC')::int AS doy`
				);
				// a POSIX zone that springs forward two weeks out and falls back half a
				// year on: a change inside the lifetime, whatever today is
				const start = ((today!.doy + 14) % 365) + 1;
				const end = ((today!.doy + 194) % 365) + 1;
				await tx.query(`SET LOCAL TimeZone = '<-05>5<-04>,J${start},J${end}'`);
				await query_create_session({ db: tx }, token_hash, account_id);
				return tx.query<{ lifetime_s: string | number }>(
					`SELECT EXTRACT(EPOCH FROM expires_at - created_at) AS lifetime_s
				 FROM auth_session WHERE id = $1`,
					[token_hash]
				);
			});
			assert.ok(row);
			assert.strictEqual(Number(row.lifetime_s), AUTH_SESSION_LIFETIME_MS / 1000);
		}
	);

	test('create and get_valid returns the session', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'alice');
		const token = generate_session_token();
		const token_hash = hash_session_token(token);
		await query_create_session(deps, token_hash, account_id);

		const session = await query_session_get_valid(deps, token_hash);
		assert.ok(session);
		assert.strictEqual(session.id, token_hash);
		assert.strictEqual(session.account_id, account_id);
	});

	test('get_valid returns undefined for expired session', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'bob');
		const token_hash = hash_session_token('expired_token');
		await create_test_session_row(db, token_hash, account_id, -1);

		const session = await query_session_get_valid(deps, token_hash);
		assert.strictEqual(session, undefined);
	});

	test('get_valid returns undefined for missing session', async () => {
		const db = get_db();
		const deps = { db };
		const session = await query_session_get_valid(deps, 'nonexistent_hash');
		assert.strictEqual(session, undefined);
	});

	test('revoke deletes the session', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'charlie');
		const token_hash = hash_session_token('revoke_me');
		await query_create_session(deps, token_hash, account_id);

		await query_session_revoke_by_hash_unscoped(deps, token_hash);
		const session = await query_session_get_valid(deps, token_hash);
		assert.strictEqual(session, undefined);
	});

	test('revoke_by_hash is unscoped — can revoke any account session (trust boundary)', async () => {
		// revoke_by_hash has no account_id constraint. Callers must ensure the hash
		// comes from a trusted source (e.g. the authenticated session cookie).
		// For user-facing revocation, use revoke_for_account which includes an IDOR guard.
		const db = get_db();
		const deps = { db };
		const { account_id: alice_id } = await create_test_account(db, 'alice_unscoped');
		const { account_id: bob_id } = await create_test_account(db, 'bob_unscoped');
		const alice_hash = hash_session_token('alice_trust_boundary');
		const bob_hash = hash_session_token('bob_trust_boundary');
		await query_create_session(deps, alice_hash, alice_id);
		await query_create_session(deps, bob_hash, bob_id);

		// bob has no relationship to alice's session, but revoke_by_hash succeeds
		// because it operates on hash alone — this is intentional
		await query_session_revoke_by_hash_unscoped(deps, alice_hash);
		const alice_session = await query_session_get_valid(deps, alice_hash);
		assert.strictEqual(
			alice_session,
			undefined,
			'unscoped revoke should delete any session by hash'
		);
		// bob's session is unaffected
		const bob_session = await query_session_get_valid(deps, bob_hash);
		assert.ok(bob_session, 'other account session should survive');
	});

	test('revoke_by_hash is a silent no-op for nonexistent hash', async () => {
		const db = get_db();
		const deps = { db };
		// should not throw
		await query_session_revoke_by_hash_unscoped(deps, 'nonexistent_hash');
	});

	test('revoke_all_for_account deletes all sessions', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'dave');
		await query_create_session(deps, hash_session_token('session1'), account_id);
		await query_create_session(deps, hash_session_token('session2'), account_id);
		await query_create_session(deps, hash_session_token('session3'), account_id);

		const count = await query_session_revoke_all_for_account(deps, account_id);
		assert.strictEqual(count, 3);

		const list = await query_session_list_for_account(deps, account_id);
		assert.strictEqual(list.length, 0);
	});

	test('list_for_account returns sessions newest first', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'eve');
		await query_create_session(deps, hash_session_token('first'), account_id);
		await query_create_session(deps, hash_session_token('second'), account_id);

		const list = await query_session_list_for_account(deps, account_id);
		assert.strictEqual(list.length, 2);
		// newest first
		assert.ok(new Date(list[0]!.created_at) >= new Date(list[1]!.created_at));
	});

	test('a validated session is never renewed — expires_at is immutable', async () => {
		// The hard cap: there is no touch/renewal query. `query_session_get_valid`
		// is a pure read, so N validations leave the row byte-identical — a
		// leaked cookie cannot keep itself alive by being used.
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'frank');
		const token_hash = hash_session_token('touch_me');
		await query_create_session(deps, token_hash, account_id);

		const before = await query_session_get_valid(deps, token_hash);
		assert.ok(before);
		const again = await query_session_get_valid(deps, token_hash);
		assert.ok(again);
		// The whole row, so a future mutable column can't dodge the assertion —
		// less the time left, which the read computes and which only shrinks.
		const { expires_in_ms: before_left, ...before_row } = before;
		const { expires_in_ms: again_left, ...again_row } = again;
		assert.deepEqual(again_row, before_row);
		assert.ok(again_left <= before_left, 'the time left never grows');
	});

	test('cleanup_expired removes expired sessions and returns their ids', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'grace');
		const expired_1 = hash_session_token('expired1');
		const expired_2 = hash_session_token('expired2');
		await create_test_session_row(db, expired_1, account_id, -1);
		await create_test_session_row(db, expired_2, account_id, -1);
		await query_create_session(deps, hash_session_token('active'), account_id);

		// the ids are the token hashes a caller closes connections by; the
		// delete returns them in no order worth pinning
		const swept = await query_session_cleanup_expired(deps);
		assert.deepEqual([...swept].sort(), [expired_1, expired_2].sort());

		const list = await query_session_list_for_account(deps, account_id);
		assert.strictEqual(list.length, 1);

		assert.deepEqual(await query_session_cleanup_expired(deps), []);
	});

	test('revoke_for_account succeeds for own session', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'iris');
		const token_hash = hash_session_token('own_session');
		await query_create_session(deps, token_hash, account_id);

		const revoked = await query_session_revoke_for_account(deps, token_hash, account_id);
		assert.strictEqual(revoked, true);

		const session = await query_session_get_valid(deps, token_hash);
		assert.strictEqual(session, undefined);
	});

	test('revoke_for_account fails for other account session', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id: alice_id } = await create_test_account(db, 'alice_rfa');
		const { account_id: bob_id } = await create_test_account(db, 'bob_rfa');
		const token_hash = hash_session_token('alice_session');
		await query_create_session(deps, token_hash, alice_id);

		// Bob tries to revoke Alice's session
		const revoked = await query_session_revoke_for_account(deps, token_hash, bob_id);
		assert.strictEqual(revoked, false);

		// Alice's session is still valid
		const session = await query_session_get_valid(deps, token_hash);
		assert.ok(session);
	});

	test('revoke_for_account returns false for nonexistent session', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'jack');

		const revoked = await query_session_revoke_for_account(deps, 'nonexistent_hash', account_id);
		assert.strictEqual(revoked, false);
	});

	test('sessions cascade delete with account', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'heidi');
		await query_create_session(deps, hash_session_token('cascade_me'), account_id);

		await query_purge_account(deps, account_id);

		const list = await query_session_list_for_account(deps, account_id);
		assert.strictEqual(list.length, 0);
	});

	test('enforce_session_limit returns 0 when under limit', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'limit_under');
		await query_create_session(deps, hash_session_token('s1'), account_id);
		await query_create_session(deps, hash_session_token('s2'), account_id);

		const evicted = await query_session_enforce_limit(
			deps,
			account_id,
			hash_session_token('s2'),
			5
		);
		assert.strictEqual(evicted.length, 0);

		const list = await query_session_list_for_account(deps, account_id);
		assert.strictEqual(list.length, 2);
	});

	test('enforce_session_limit evicts oldest when over limit', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'limit_over');
		const expires = new Date(Date.now() + AUTH_SESSION_LIFETIME_MS).toISOString();
		// insert with explicit created_at to ensure deterministic ordering
		const base = Date.now();
		for (const [label, offset] of [
			['oldest', 0],
			['old', 1000],
			['new', 2000],
			['newest', 3000]
		] as const) {
			await db.query(
				`INSERT INTO auth_session (id, account_id, expires_at, created_at) VALUES ($1, $2, $3, $4)`,
				[hash_session_token(label), account_id, expires, new Date(base + offset).toISOString()]
			);
		}

		const evicted = await query_session_enforce_limit(
			deps,
			account_id,
			hash_session_token('newest'),
			2
		);
		// the evicted sessions' ids — what the caller closes connections by
		assert.deepStrictEqual(
			[...evicted].sort(),
			[hash_session_token('oldest'), hash_session_token('old')].sort()
		);

		const list = await query_session_list_for_account(deps, account_id);
		assert.strictEqual(list.length, 2);
		// newest sessions should be kept (list is newest-first)
		assert.strictEqual(list[0]!.id, hash_session_token('newest'));
		assert.strictEqual(list[1]!.id, hash_session_token('new'));
	});

	test('enforce_session_limit with max 1 keeps only the latest', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'limit_one');
		const expires = new Date(Date.now() + AUTH_SESSION_LIFETIME_MS).toISOString();
		// insert with explicit created_at to ensure deterministic ordering
		const base = Date.now();
		for (const [label, offset] of [
			['first', 0],
			['second', 1000],
			['third', 2000]
		] as const) {
			await db.query(
				`INSERT INTO auth_session (id, account_id, expires_at, created_at) VALUES ($1, $2, $3, $4)`,
				[hash_session_token(label), account_id, expires, new Date(base + offset).toISOString()]
			);
		}

		const evicted = await query_session_enforce_limit(
			deps,
			account_id,
			hash_session_token('third'),
			1
		);
		assert.strictEqual(evicted.length, 2);

		const list = await query_session_list_for_account(deps, account_id);
		assert.strictEqual(list.length, 1);
		assert.strictEqual(list[0]!.id, hash_session_token('third'));
	});

	test('enforce_session_limit never evicts the minted session, even when it is the oldest', async () => {
		// `created_at` is the transaction's start, so a login whose transaction
		// began before another's but took the account lock after it carries
		// the older timestamp: newest-first ordering alone could evict the
		// session it answers with
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'limit_minted_oldest');
		const expires = new Date(Date.now() + AUTH_SESSION_LIFETIME_MS).toISOString();
		const base = Date.now();
		for (const [label, offset] of [
			['minted', 0],
			['older', 1000],
			['newer', 2000],
			['newest', 3000]
		] as const) {
			await db.query(
				`INSERT INTO auth_session (id, account_id, expires_at, created_at) VALUES ($1, $2, $3, $4)`,
				[hash_session_token(label), account_id, expires, new Date(base + offset).toISOString()]
			);
		}

		const evicted = await query_session_enforce_limit(
			deps,
			account_id,
			hash_session_token('minted'),
			3
		);
		assert.deepStrictEqual(evicted, [hash_session_token('older')]);

		const list = await query_session_list_for_account(deps, account_id);
		assert.deepStrictEqual(
			list.map((row) => row.id),
			[hash_session_token('newest'), hash_session_token('newer'), hash_session_token('minted')]
		);
	});

	test('enforce_session_limit does not affect other accounts', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id: alice_id } = await create_test_account(db, 'limit_alice');
		const { account_id: bob_id } = await create_test_account(db, 'limit_bob');
		await query_create_session(deps, hash_session_token('alice_s1'), alice_id);
		await query_create_session(deps, hash_session_token('alice_s2'), alice_id);
		await query_create_session(deps, hash_session_token('alice_s3'), alice_id);
		await query_create_session(deps, hash_session_token('bob_s1'), bob_id);

		await query_session_enforce_limit(deps, alice_id, hash_session_token('alice_s3'), 1);

		const alice_list = await query_session_list_for_account(deps, alice_id);
		assert.strictEqual(alice_list.length, 1);
		const bob_list = await query_session_list_for_account(deps, bob_id);
		assert.strictEqual(bob_list.length, 1);
	});

	// Table-driven enforce_session_limit matrix
	const limit_cases = [
		{ session_count: 0, limit: 5, expected_evictions: 0, name: 'no sessions, high limit' },
		{ session_count: 1, limit: 5, expected_evictions: 0, name: 'one session under limit' },
		{ session_count: 5, limit: 5, expected_evictions: 0, name: 'at exact limit' },
		{ session_count: 6, limit: 5, expected_evictions: 1, name: 'one over limit' },
		{ session_count: 10, limit: 3, expected_evictions: 7, name: 'many over limit' },
		{
			session_count: 3,
			limit: 0,
			expected_evictions: 2,
			name: 'limit zero keeps the minted session'
		},
		{ session_count: 1, limit: 1, expected_evictions: 0, name: 'single session at limit one' }
	];

	for (const { session_count, limit, expected_evictions, name } of limit_cases) {
		test(`enforce_session_limit matrix: ${name}`, async () => {
			const db = get_db();
			const deps = { db };
			const { account_id } = await create_test_account(db, `matrix_${name.replaceAll(' ', '_')}`);

			// the last one inserted stands in for the session the mint just made
			let minted_hash = hash_session_token(generate_session_token());
			for (let i = 0; i < session_count; i++) {
				const token = generate_session_token();
				const token_hash = hash_session_token(token);
				minted_hash = token_hash;
				await query_create_session(deps, token_hash, account_id);
			}

			const evicted = await query_session_enforce_limit(deps, account_id, minted_hash, limit);
			assert.strictEqual(evicted.length, expected_evictions);

			const remaining = await query_session_list_for_account(deps, account_id);
			assert.strictEqual(remaining.length, session_count - expected_evictions);
		});
	}

	// Table-driven revoke_for_account IDOR matrix
	const idor_cases = [
		{ name: 'own session succeeds', use_own_id: true, expected: true },
		{ name: 'other account fails', use_own_id: false, expected: false }
	];

	for (const { name, use_own_id, expected } of idor_cases) {
		test(`revoke_for_account IDOR: ${name}`, async () => {
			const db = get_db();
			const deps = { db };
			const { account_id: owner_id } = await create_test_account(
				db,
				`idor_owner_${name.replaceAll(' ', '_')}`
			);
			const { account_id: other_id } = await create_test_account(
				db,
				`idor_other_${name.replaceAll(' ', '_')}`
			);
			const token = generate_session_token();
			const token_hash = hash_session_token(token);
			await query_create_session(deps, token_hash, owner_id);

			const account_id_to_use = use_own_id ? owner_id : other_id;
			const revoked = await query_session_revoke_for_account(deps, token_hash, account_id_to_use);
			assert.strictEqual(revoked, expected);

			const session = await query_session_get_valid(deps, token_hash);
			if (expected) {
				assert.strictEqual(session, undefined);
			} else {
				assert.ok(session);
			}
		});
	}

	test('enforce_session_limit counts expired sessions toward the limit', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'limit_expired');
		// 2 expired + 1 active = 3 total
		await create_test_session_row(db, hash_session_token('expired_a'), account_id, -1);
		await create_test_session_row(db, hash_session_token('expired_b'), account_id, -1);
		await query_create_session(deps, hash_session_token('active'), account_id);

		// max 3 — no eviction because expired sessions count toward the total
		const evicted = await query_session_enforce_limit(
			deps,
			account_id,
			hash_session_token('active'),
			3
		);
		assert.strictEqual(evicted.length, 0);

		// all 3 still in the table (expired ones not cleaned up by enforce)
		const all = await db.query<{ id: string }>(
			'SELECT id FROM auth_session WHERE account_id = $1',
			[account_id]
		);
		assert.strictEqual(all.length, 3);
	});

	test('list_all_active returns active sessions with username, excludes expired', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id: alice_id } = await create_test_account(db, 'active_alice');
		const { account_id: bob_id } = await create_test_account(db, 'active_bob');

		// Alice gets an active session
		await query_create_session(deps, hash_session_token('alice_active'), alice_id);
		// Bob gets an expired session
		await create_test_session_row(db, hash_session_token('bob_expired'), bob_id, -1);

		const active_sessions = (await query_session_list_all_active(deps, 200, null)).items;

		// Only Alice's active session should appear
		const alice_sessions = active_sessions.filter((s) => s.account_id === alice_id);
		assert.strictEqual(alice_sessions.length, 1);
		assert.strictEqual(alice_sessions[0]!.username, 'active_alice');

		// Bob's expired session should not appear
		const bob_sessions = active_sessions.filter((s) => s.account_id === bob_id);
		assert.strictEqual(bob_sessions.length, 0);
	});

	test('list_all_active pages: a walk over sessions that share a created_at visits each live one once, by id', async () => {
		const db = get_db();
		const deps = { db };
		const { account_id } = await create_test_account(db, 'walk_alice');
		const ids: Array<string> = [];
		for (let i = 0; i < 8; i++) {
			const id = hash_session_token(`walk_${i}`);
			// one expired among them, which no page lists
			await create_test_session_row(db, id, account_id, i === 3 ? -1 : 3600);
			if (i !== 3) ids.push(id);
		}
		await db.query(`UPDATE auth_session SET created_at = '2026-01-01T00:00:00Z'`);
		const expected = ids.toSorted().reverse();

		for (const limit of [1, 2, 3, 7, 8]) {
			const seen: Array<string> = [];
			let cursor: string | null = null;
			for (let pages = 0; pages < 10; pages++) {
				const after =
					cursor === null
						? null
						: (parse_list_page_cursor(cursor, ADMIN_SESSION_LIST_CURSOR_GRAMMAR)?.position ?? null);
				assert.ok(cursor === null || after, 'a minted cursor parses');
				const page = await query_session_list_all_active(deps, limit, after);
				assert.ok(page.items.length <= limit);
				seen.push(...page.items.map((s) => s.id));
				cursor = page.next_cursor;
				if (cursor === null) break;
			}
			assert.strictEqual(cursor, null, `limit ${limit}: the walk ends`);
			assert.deepEqual(seen, expected, `limit ${limit}`);
		}
	});
});
