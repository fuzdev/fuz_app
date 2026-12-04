/**
 * Tests for api_token_queries.ts - API token CRUD and validation.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	query_api_token_touch,
	query_create_api_token,
	query_validate_api_token,
	query_revoke_all_api_tokens_for_account,
	query_revoke_api_token_for_account,
	query_api_token_list_for_account,
	query_api_token_enforce_limit
} from '#lib/auth/api_token_queries.ts';
import { generate_api_token } from '#lib/auth/api_token.ts';
import { query_create_account, query_create_actor } from '#lib/auth/account_queries.ts';
import { is_pg_unique_violation } from '#lib/db/pg_error.ts';

import { describe_db } from '../db_fixture.ts';
import { token_scope_full, token_scope_methods } from '../../lib/auth/token_scope.ts';

const log = new Logger('test', { level: 'off' });

/** Create a test account + actor and return both ids. */
const setup_account = async (
	get_db: () => import('#lib/db/db.ts').Db
): Promise<{ account_id: string; actor_id: string }> => {
	const db = get_db();
	const deps = { db };
	const account = await query_create_account(deps, {
		username: 'token_user',
		password_hash: 'hash'
	});
	const actor = await query_create_actor(deps, account.id, 'token_user');
	return { account_id: account.id, actor_id: actor.id };
};

describe_db('ApiTokenQueries', (get_db) => {
	describe('create', () => {
		test('stores a token and returns the record', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token_hash } = generate_api_token();

			const token = await query_create_api_token(
				deps,
				id,
				account_id,
				'my-token',
				token_hash,
				token_scope_full()
			);

			assert.strictEqual(token.id, id);
			assert.strictEqual(token.account_id, account_id);
			assert.strictEqual(token.name, 'my-token');
			assert.strictEqual(token.token_hash, token_hash);
			assert.strictEqual(token.expires_at, null);
			assert.ok(token.created_at);
		});

		test('stores a token with expiration', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token_hash } = generate_api_token();
			const expires = new Date('2099-01-01T00:00:00Z');

			const token = await query_create_api_token(
				deps,
				id,
				account_id,
				'expiring',
				token_hash,
				token_scope_full(),
				expires
			);

			assert.ok(token.expires_at);
		});

		// Pins the `api_token_hash_unique_index` migration. `query_validate_api_token`
		// resolves a token with an at-most-one read on both spines, so two rows
		// sharing a hash would let the impls disagree about which credential
		// answered — the index makes that unrepresentable rather than improbable.
		test('a duplicate token_hash is rejected by the unique index', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token_hash } = generate_api_token();
			await query_create_api_token(deps, id, account_id, 'first', token_hash, token_scope_full());

			const error = await assert_rejects(() =>
				query_create_api_token(
					deps,
					generate_api_token().id,
					account_id,
					'second',
					token_hash,
					token_scope_full()
				)
			);

			assert.ok(is_pg_unique_violation(error), `expected a unique violation, got ${error.message}`);
		});
	});

	describe('validate', () => {
		test('returns the token for a valid raw token', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token, token_hash } = generate_api_token();
			await query_create_api_token(deps, id, account_id, 'valid', token_hash, token_scope_full());

			const result = await query_validate_api_token({ db, log }, token);

			assert.ok(result);
			assert.strictEqual(result.id, id);
			assert.strictEqual(result.account_id, account_id);
		});

		test('returns the stored scope parsed', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token, token_hash } = generate_api_token();
			const scope = token_scope_methods(['account_verify']);
			await query_create_api_token(deps, id, account_id, 'narrowed', token_hash, scope);

			const result = await query_validate_api_token({ db, log }, token);

			assert.ok(result);
			assert.deepStrictEqual(result.scope, scope);
		});

		test('refuses a token whose stored scope is unreadable', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token, token_hash } = generate_api_token();
			await query_create_api_token(deps, id, account_id, 'garbled', token_hash, token_scope_full());
			// a version no reader understands — fail-closed, never widened to `full`
			await db.query(`UPDATE api_token SET scope = $1::jsonb WHERE id = $2`, [
				JSON.stringify({ version: 999, kind: 'full' }),
				id
			]);

			const result = await query_validate_api_token({ db, log }, token);

			assert.strictEqual(result, undefined);
		});

		test('returns undefined for unknown token', async () => {
			const db = get_db();

			const result = await query_validate_api_token({ db, log }, 'secret_fuz_token_unknown');

			assert.strictEqual(result, undefined);
		});

		test('returns undefined for expired token', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token, token_hash } = generate_api_token();
			const past = new Date('2000-01-01T00:00:00Z');
			await query_create_api_token(
				deps,
				id,
				account_id,
				'expired',
				token_hash,
				token_scope_full(),
				past
			);

			const result = await query_validate_api_token({ db, log }, token);

			assert.strictEqual(result, undefined);
		});

		test('records no use', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token, token_hash } = generate_api_token();
			await query_create_api_token(deps, id, account_id, 'unused', token_hash, token_scope_full());

			assert.ok(await query_validate_api_token({ db, log }, token));

			// the bearer leg touches the token once its account is also live
			const rows = await db.query<{ last_used_at: string | null; last_used_ip: string | null }>(
				`SELECT last_used_at, last_used_ip FROM api_token WHERE id = $1`,
				[id]
			);
			assert.deepStrictEqual(rows[0], { last_used_at: null, last_used_ip: null });
		});
	});

	describe('revoke', () => {
		test('deletes an existing token', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token_hash } = generate_api_token();
			await query_create_api_token(deps, id, account_id, 'doomed', token_hash, token_scope_full());

			const result = await query_revoke_api_token_for_account(deps, id, account_id);

			assert.strictEqual(result, true);
		});

		test('returns false for non-existent token', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };

			const result = await query_revoke_api_token_for_account(deps, 'tok_nonexistent', account_id);

			assert.strictEqual(result, false);
		});

		test('revoked token cannot be validated', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token, token_hash } = generate_api_token();
			await query_create_api_token(
				deps,
				id,
				account_id,
				'revoke-me',
				token_hash,
				token_scope_full()
			);
			await query_revoke_api_token_for_account(deps, id, account_id);

			const result = await query_validate_api_token({ db, log }, token);

			assert.strictEqual(result, undefined);
		});
	});

	describe('revoke_all_for_account', () => {
		test('revokes all tokens for the account', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			for (let i = 0; i < 3; i++) {
				const { id, token_hash } = generate_api_token();
				await query_create_api_token(
					deps,
					id,
					account_id,
					`token-${i}`,
					token_hash,
					token_scope_full()
				);
			}

			const count = await query_revoke_all_api_tokens_for_account(deps, account_id);

			assert.strictEqual(count, 3);
		});

		test('returns 0 for account with no tokens', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };

			const count = await query_revoke_all_api_tokens_for_account(deps, account_id);

			assert.strictEqual(count, 0);
		});
	});

	describe('revoke_for_account', () => {
		test('revokes token belonging to the account', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token_hash } = generate_api_token();
			await query_create_api_token(deps, id, account_id, 'mine', token_hash, token_scope_full());

			const result = await query_revoke_api_token_for_account(deps, id, account_id);

			assert.strictEqual(result, true);
		});

		test('rejects revocation for wrong account (IDOR guard)', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token_hash } = generate_api_token();
			await query_create_api_token(
				deps,
				id,
				account_id,
				'protected',
				token_hash,
				token_scope_full()
			);

			const result = await query_revoke_api_token_for_account(
				deps,
				id,
				'00000000-0000-0000-0000-000000000099'
			);

			assert.strictEqual(result, false);

			// Token should still be valid
			const listed = await query_api_token_list_for_account(deps, account_id);
			assert.strictEqual(listed.length, 1);
		});
	});

	describe('list_for_account', () => {
		test('lists tokens without token_hash', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token_hash } = generate_api_token();
			await query_create_api_token(deps, id, account_id, 'listed', token_hash, token_scope_full());

			const tokens = await query_api_token_list_for_account(deps, account_id);

			assert.strictEqual(tokens.length, 1);
			assert.strictEqual(tokens[0]!.id, id);
			assert.strictEqual(tokens[0]!.name, 'listed');
			assert.strictEqual('token_hash' in tokens[0]!, false);
		});

		test('returns empty array for account with no tokens', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };

			const tokens = await query_api_token_list_for_account(deps, account_id);

			assert.strictEqual(tokens.length, 0);
		});

		test('returns multiple tokens', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			for (let i = 0; i < 3; i++) {
				const { id, token_hash } = generate_api_token();
				await query_create_api_token(
					deps,
					id,
					account_id,
					`token-${i}`,
					token_hash,
					token_scope_full()
				);
			}

			const tokens = await query_api_token_list_for_account(deps, account_id);

			assert.strictEqual(tokens.length, 3);
			const names = tokens.map((t) => t.name).sort();
			assert.deepStrictEqual(names, ['token-0', 'token-1', 'token-2']);
		});
	});

	describe('touch', () => {
		test('sets last_used_ip and last_used_at', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token_hash } = generate_api_token();
			await query_create_api_token(
				deps,
				id,
				account_id,
				'ip-tracked',
				token_hash,
				token_scope_full()
			);

			await query_api_token_touch(deps, id, '203.0.113.42');

			const after = await db.query<{ last_used_ip: string | null; last_used_at: string | null }>(
				`SELECT last_used_ip, last_used_at FROM api_token WHERE id = $1`,
				[id]
			);
			assert.strictEqual(after[0]?.last_used_ip, '203.0.113.42');
			assert.ok(after[0]?.last_used_at, 'last_used_at should be set by the touch');
		});

		test('an unresolved client IP records null', async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };
			const { id, token_hash } = generate_api_token();
			await query_create_api_token(deps, id, account_id, 'no-ip', token_hash, token_scope_full());

			await query_api_token_touch(deps, id, undefined);

			const after = await db.query<{ last_used_ip: string | null; last_used_at: string | null }>(
				`SELECT last_used_ip, last_used_at FROM api_token WHERE id = $1`,
				[id]
			);
			assert.strictEqual(after[0]?.last_used_ip, null);
			assert.ok(after[0]?.last_used_at);
		});
	});

	// Table-driven enforce_token_limit matrix
	const limit_cases = [
		{ token_count: 0, limit: 5, expected_evictions: 0, name: 'no tokens, high limit' },
		{ token_count: 1, limit: 10, expected_evictions: 0, name: 'one token under limit' },
		{ token_count: 5, limit: 5, expected_evictions: 0, name: 'at exact limit' },
		{ token_count: 5, limit: 2, expected_evictions: 3, name: 'evicts oldest beyond limit' },
		{ token_count: 4, limit: 4, expected_evictions: 0, name: 'at exact limit (4)' },
		{ token_count: 3, limit: 0, expected_evictions: 2, name: 'limit zero keeps the minted token' },
		{ token_count: 1, limit: 1, expected_evictions: 0, name: 'single token at limit one' }
	];

	for (const { token_count, limit, expected_evictions, name } of limit_cases) {
		test(`enforce_token_limit matrix: ${name}`, async () => {
			const { account_id } = await setup_account(get_db);
			const db = get_db();
			const deps = { db };

			// the last one inserted stands in for the token the mint just made
			let minted_id = '';
			for (let i = 0; i < token_count; i++) {
				const { id, token_hash } = generate_api_token();
				minted_id = id;
				await query_create_api_token(
					deps,
					id,
					account_id,
					`token-${i}`,
					token_hash,
					token_scope_full()
				);
			}

			const evicted = await query_api_token_enforce_limit(deps, account_id, minted_id, limit);
			assert.strictEqual(evicted.length, expected_evictions);

			const remaining = await query_api_token_list_for_account(deps, account_id);
			assert.strictEqual(remaining.length, token_count - expected_evictions);
		});
	}
});
