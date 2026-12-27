/**
 * Tests for `create_capped_api_token`: the rows it writes, the closes it queues,
 * and when it mints nothing. The order of its lock against a concurrent delete,
 * password change or mint is in `credential_mint_race.db.test.ts`, through
 * `account_token_create`.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import { query_account_soft_delete, query_create_account } from '#lib/auth/account_queries.ts';
import { DEFAULT_MAX_TOKENS } from '#lib/auth/account_route_schema.ts';
import { generate_api_token, hash_api_token } from '#lib/auth/api_token.ts';
import {
	create_capped_api_token,
	query_api_token_find_for_account,
	query_create_api_token,
	query_validate_api_token,
	type CappedApiToken,
	type CreateCappedApiTokenOptions
} from '#lib/auth/api_token_queries.ts';
import { create_audit_emitter } from '#lib/auth/audit_emitter.ts';
import { query_audit_log_find_with_usernames } from '#lib/auth/audit_log_queries.ts';
import {
	generate_session_token,
	hash_session_token,
	query_create_session,
	query_session_revoke_by_hash_unscoped
} from '#lib/auth/session_queries.ts';
import { token_scope_full, token_scope_methods } from '#lib/auth/token_scope.ts';
import type { Db } from '#lib/db/db.ts';
import {
	flush_post_commit_effects,
	transaction_with_post_commit_rollback,
	type RequestEffectsContext
} from '#lib/http/pending_effects.ts';
import { install_audit_drift_guard } from '#lib/testing/audit_drift_guard.ts';
import { create_recording_closer } from '#lib/testing/connection_closer_helpers.ts';

import { describe_db } from '../db_fixture.ts';

const log = new Logger('test', { level: 'off' });

const CLIENT_IP = '203.0.113.7';

/** An account, a live session of it, and a mint on them as a request's transaction runs it. */
const setup = async (db: Db, username = 'minter') => {
	const account = await query_create_account({ db }, { username, password_hash: 'hash' });
	const session_hash = hash_session_token(generate_session_token());
	await query_create_session({ db }, session_hash, account.id);

	const recording = create_recording_closer();
	const deps = {
		log,
		audit: create_audit_emitter({ db, log }),
		connection_closer: recording.closer
	};
	const request: RequestEffectsContext = { db, pending_effects: [], post_commit_effects: [] };

	const mint = (
		overrides: Partial<Omit<CreateCappedApiTokenOptions, 'deps' | 'ctx'>> & {
			session_hash?: string | null;
		} = {}
	): Promise<CappedApiToken | null> => {
		const { session_hash: overridden = session_hash, ...rest } = overrides;
		return transaction_with_post_commit_rollback(request, (tx) =>
			create_capped_api_token({
				deps,
				ctx: {
					...tx,
					client_ip: CLIENT_IP,
					credential_type: 'session',
					session_hash: overridden
				},
				account_id: account.id,
				name: 'minted',
				scope: token_scope_full(),
				expires_at: null,
				...rest
			})
		);
	};

	/** Store a token directly, `age_days` old. */
	const seed = async (age_days: number): Promise<string> => {
		const { id, token_hash } = generate_api_token();
		await query_create_api_token(
			{ db },
			id,
			account.id,
			`seeded ${age_days}`,
			token_hash,
			token_scope_full()
		);
		await db.query(
			`UPDATE api_token SET created_at = NOW() - make_interval(days => $1::int) WHERE id = $2`,
			[age_days, id]
		);
		return id;
	};

	const token_ids = async (): Promise<Array<string>> =>
		(await query_api_token_find_for_account({ db }, account.id)).map((row) => row.id);

	const assert_minted_nothing = async (): Promise<void> => {
		assert.deepStrictEqual(await token_ids(), []);
		assert.deepStrictEqual(await query_audit_log_find_with_usernames({ db }), []);
		assert.strictEqual(request.post_commit_effects.length, 0);
	};

	return {
		deps,
		account_id: account.id,
		session_hash,
		request,
		closes: recording.calls,
		mint,
		seed,
		token_ids,
		assert_minted_nothing
	};
};

describe_db(
	'create_capped_api_token',
	(get_db) => {
		install_audit_drift_guard();

		describe('mint', () => {
			test('stores the hash of the token it answers, with the scope and the expiry', async () => {
				const db = get_db();
				const { mint, account_id } = await setup(db);
				const scope = token_scope_methods(['account_verify']);

				const minted = await mint({ scope, expires_at: new Date('2099-01-02T03:04:05.678Z') });

				assert.ok(minted);
				assert.strictEqual(minted.expires_at, '2099-01-02T03:04:05Z');
				const row = await query_validate_api_token({ db, log }, minted.token);
				assert.ok(row);
				assert.strictEqual(row.id, minted.id);
				assert.strictEqual(row.account_id, account_id);
				assert.strictEqual(row.name, 'minted');
				assert.strictEqual(row.token_hash, hash_api_token(minted.token));
				assert.strictEqual(row.expires_at, minted.expires_at);
				assert.deepStrictEqual(row.scope, scope);
			});

			test('a null expiry mints a token that never expires', async () => {
				const db = get_db();
				const { mint } = await setup(db);
				const minted = await mint();
				assert.ok(minted);
				assert.strictEqual(minted.expires_at, null);
				const row = await query_validate_api_token({ db, log }, minted.token);
				assert.strictEqual(row?.expires_at, null);
			});

			test('writes one token_create audit row', async () => {
				const db = get_db();
				const { mint, account_id } = await setup(db);
				const minted = await mint();
				assert.ok(minted);
				const events = await query_audit_log_find_with_usernames({ db });
				assert.strictEqual(events.length, 1);
				const event = events[0]!;
				assert.strictEqual(event.event_type, 'token_create');
				assert.strictEqual(event.outcome, 'success');
				assert.strictEqual(event.account_id, account_id);
				assert.strictEqual(event.actor_id, null);
				assert.strictEqual(event.ip, CLIENT_IP);
				assert.deepStrictEqual(event.metadata, {
					token_id: minted.id,
					name: 'minted',
					credential_type: 'session'
				});
			});
		});

		describe('cap', () => {
			test('evicts the oldest others and queues their closes, run after the commit', async () => {
				const db = get_db();
				const { mint, seed, token_ids, request, closes } = await setup(db);
				const oldest = await seed(3);
				const older = await seed(2);
				const newest = await seed(1);

				const minted = await mint({ max_tokens: 2 });

				assert.ok(minted);
				assert.sameMembers(await token_ids(), [minted.id, newest]);
				assert.deepStrictEqual(closes, [], 'nothing closes before the flush');

				await flush_post_commit_effects(request.post_commit_effects, log);
				assert.sameDeepMembers(closes, [
					{ kind: 'token', api_token_id: oldest },
					{ kind: 'token', api_token_id: older }
				]);
			});

			test('is DEFAULT_MAX_TOKENS when max_tokens is omitted', async () => {
				const db = get_db();
				const { mint, seed, token_ids } = await setup(db);
				const oldest = await seed(DEFAULT_MAX_TOKENS);
				for (let i = DEFAULT_MAX_TOKENS - 1; i > 0; i--) await seed(i);

				const minted = await mint();

				assert.ok(minted);
				const ids = await token_ids();
				assert.strictEqual(ids.length, DEFAULT_MAX_TOKENS);
				assert.include(ids, minted.id);
				assert.notInclude(ids, oldest);
			});

			test('null evicts nothing', async () => {
				const db = get_db();
				const { mint, seed, token_ids, request, closes } = await setup(db);
				for (let i = DEFAULT_MAX_TOKENS; i > 0; i--) await seed(i);

				assert.ok(await mint({ max_tokens: null }));

				assert.strictEqual((await token_ids()).length, DEFAULT_MAX_TOKENS + 1);
				await flush_post_commit_effects(request.post_commit_effects, log);
				assert.deepStrictEqual(closes, []);
			});
		});

		describe('refusal answers null and writes nothing', () => {
			test('no session', async () => {
				const { mint, assert_minted_nothing } = await setup(get_db());
				assert.strictEqual(await mint({ session_hash: null }), null);
				await assert_minted_nothing();
			});

			test('a revoked session', async () => {
				const db = get_db();
				const { mint, session_hash, assert_minted_nothing } = await setup(db);
				await query_session_revoke_by_hash_unscoped({ db }, session_hash);
				assert.strictEqual(await mint(), null);
				await assert_minted_nothing();
			});

			test("another account's session", async () => {
				const db = get_db();
				const { mint, assert_minted_nothing } = await setup(db);
				const other = await setup(db, 'other');
				assert.strictEqual(await mint({ session_hash: other.session_hash }), null);
				await assert_minted_nothing();
			});

			test('a tombstoned account whose session row stands', async () => {
				const db = get_db();
				const { mint, account_id, assert_minted_nothing } = await setup(db);
				await query_account_soft_delete({ db }, account_id, null);
				assert.strictEqual(await mint(), null);
				await assert_minted_nothing();
			});
		});

		test('a refused audit row throws, and the transaction keeps every token and closes none', async () => {
			const { deps, mint, seed, token_ids, request, closes } = await setup(get_db());
			const seeded = [await seed(3), await seed(2), await seed(1)];
			deps.audit = {
				...deps.audit,
				emit: () => Promise.reject(new Error('the audit row is refused'))
			};

			await assert_rejects(() => mint({ max_tokens: 2 }), /the audit row is refused/);

			assert.sameMembers(await token_ids(), seeded);
			await flush_post_commit_effects(request.post_commit_effects, log);
			assert.deepStrictEqual(closes, []);
		});

		test('a scope too large to store throws, and the transaction keeps nothing', async () => {
			const { mint, assert_minted_nothing } = await setup(get_db());
			const scope = token_scope_methods(Array.from({ length: 20_000 }, (_, i) => `method_${i}`));
			await assert_rejects(() => mint({ scope }), /token scope document is \d+ bytes/);
			await assert_minted_nothing();
		});
	},
	{
		exclude_db_invariants: {
			actor_tombstone_disagrees_with_account:
				'a test tombstones an account by query, without the account delete that tombstones its actors',
			credential_of_tombstoned_account:
				'a test tombstones an account by query, its session left live'
		}
	}
);
