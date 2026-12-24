/**
 * Tests for `create_capped_session` and the `Set-Cookie` line a success
 * carries for it (`sign_session_cookie`) — verifies cookie ↔ DB coherence
 * and per-account session-cap enforcement against a real DB, the cookie read
 * back through the session middleware's reader on a real Hono app.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { Hono } from 'hono';

import { DEFAULT_MAX_SESSIONS } from '#lib/auth/account_route_schema.ts';
import type { Keyring } from '#lib/auth/keyring.ts';
import { parse_session_from_cookies, sign_session_cookie } from '#lib/auth/session_cookie.ts';
import { get_header_lines } from '#lib/http/header_lines.ts';
import {
	create_capped_session,
	hash_session_token,
	query_session_get_valid,
	query_session_find_for_account
} from '#lib/auth/session_queries.ts';
import type { Db } from '#lib/db/db.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';

import { describe_db } from '../db_fixture.ts';
import { TEST_KEY, create_test_keyring } from './session_test_helpers.ts';

const COOKIE_NAME = '__Host-test_session';

/**
 * Mint a session with `create_capped_session` and return the `Set-Cookie`
 * line a success carries for it.
 */
const fire_create_session = async (params: {
	keyring: Keyring;
	db: Db;
	account_id: string;
	max_sessions?: number | null;
}): Promise<string> => {
	const { keyring, db, account_id, max_sessions } = params;
	const { token } = await create_capped_session({ deps: { db }, account_id, max_sessions });
	return sign_session_cookie(keyring, token, COOKIE_NAME);
};

/**
 * Round-trip the `Set-Cookie` value through a request's `Cookie` line and
 * `parse_session_from_cookies` (signature verify), and return the embedded
 * session token.
 */
const read_session_token = async (set_cookie: string, keyring: Keyring): Promise<string | null> => {
	const cookie_pair = set_cookie.split(';')[0]!;
	const app = new Hono();
	app.get('/token', async (c) => {
		const read = await parse_session_from_cookies(
			get_header_lines(c, 'Cookie'),
			keyring,
			COOKIE_NAME
		);
		return c.json({ token: read.kind === 'valid' ? read.cookie.token : null });
	});
	const response = await app.request('/token', { headers: { Cookie: cookie_pair } });
	const { token } = (await response.json()) as { token: string | null };
	return token;
};

describe_db('create_capped_session', (get_db) => {
	test('cookie verifies and decoded token hashes to a real DB session row', async () => {
		const db = get_db();
		const keyring = create_test_keyring(TEST_KEY);
		const { account } = await create_test_account_with_actor(db, { username: 'alice' });

		const set_cookie = await fire_create_session({ keyring, db, account_id: account.id });
		assert.match(set_cookie, /HttpOnly/);
		assert.match(set_cookie, /Secure/);
		assert.match(set_cookie, /SameSite=Strict/);
		assert.match(set_cookie, /Path=\//);

		const token = await read_session_token(set_cookie, keyring);
		assert.ok(token, 'cookie must verify and decode via the real Hono cookie path');

		const session = await query_session_get_valid({ db }, hash_session_token(token));
		assert.ok(session, 'session row must exist for hash(token in cookie)');
		assert.strictEqual(session.account_id, account.id);
	});

	test('max_sessions caps the per-account session count by evicting oldest', async () => {
		const db = get_db();
		const keyring = create_test_keyring(TEST_KEY);
		const { account } = await create_test_account_with_actor(db, { username: 'cap' });

		const tokens: Array<string> = [];
		for (let i = 0; i < 4; i++) {
			const set_cookie = await fire_create_session({
				keyring,
				db,
				account_id: account.id,
				max_sessions: 2
			});
			const token = await read_session_token(set_cookie, keyring);
			assert.ok(token, `create #${i} must yield a verifiable token`);
			tokens.push(token);
			// Pin a distinct, strictly increasing `created_at` per create.
			// `NOW()` is the transaction timestamp, so two fast creates can tie
			// at microsecond resolution — and on a tie both the eviction's and
			// the listing's `created_at DESC` fall to the arbitrary id
			// tiebreak (see `query_session_enforce_limit`), turning "oldest"
			// nondeterministic and flaking this assertion under load. Each new
			// create's `NOW()` stays later than every stamped row, so the
			// eviction ordering is exercised for real, just without ties.
			await db.query(`UPDATE auth_session SET created_at = $2 WHERE id = $1`, [
				hash_session_token(token),
				new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString()
			]);
		}

		const sessions = await query_session_find_for_account({ db }, account.id);
		assert.strictEqual(sessions.length, 2, 'cap should evict to the newest 2');
		// `query_session_find_for_account` orders newest first; the two survivors
		// must be the last two creates, in that order, proving oldest-first eviction.
		assert.deepStrictEqual(
			sessions.map((s) => s.id),
			[hash_session_token(tokens[3]!), hash_session_token(tokens[2]!)],
			'survivors must be the two most-recently-created tokens'
		);
	});

	test('an omitted max_sessions caps at DEFAULT_MAX_SESSIONS', async () => {
		const db = get_db();
		const { account } = await create_test_account_with_actor(db, { username: 'default_cap' });

		for (let i = 0; i < DEFAULT_MAX_SESSIONS + 1; i++) {
			await create_capped_session({ deps: { db }, account_id: account.id });
		}

		const sessions = await query_session_find_for_account({ db }, account.id);
		assert.strictEqual(sessions.length, DEFAULT_MAX_SESSIONS);
	});

	test('max_sessions: null does not enforce a cap', async () => {
		const db = get_db();
		const keyring = create_test_keyring(TEST_KEY);
		const { account } = await create_test_account_with_actor(db, { username: 'no_cap' });

		for (let i = 0; i < DEFAULT_MAX_SESSIONS + 1; i++) {
			await fire_create_session({ keyring, db, account_id: account.id, max_sessions: null });
		}

		const sessions = await query_session_find_for_account({ db }, account.id);
		assert.strictEqual(sessions.length, DEFAULT_MAX_SESSIONS + 1);
	});
});
