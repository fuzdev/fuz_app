// @vitest-environment jsdom

/**
 * Tests for `AccountSessionsState` — session management UI state.
 *
 * Every operation flows through the injected `AccountSessionsRpc` adapter
 * (`find` / `revoke` / `revoke_all`).
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';

import {
	AccountSessionsState,
	create_account_sessions_rpc_adapter,
	type AccountSessionsRpc
} from '#lib/ui/account_sessions_state.svelte.ts';
import type { SessionId } from '#lib/auth/account_schema.ts';
import type { AccountSessionFindOutput } from '#lib/auth/account_action_specs.ts';

import { make_auth_session as make_session } from './session_fixtures.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { request_error_code } from './async_test_helpers.ts';

afterEach(() => {
	vi.restoreAllMocks();
});

/** Widen a bare id argument — a readable label, never parsed. */
const session_id = (id: string): SessionId => id as SessionId;

const make_rpc = (overrides: Partial<AccountSessionsRpc> = {}): AccountSessionsRpc => ({
	find: vi.fn().mockResolvedValue({ sessions: [] }),
	revoke: vi.fn().mockResolvedValue({ ok: true, revoked: true }),
	revoke_all: vi.fn().mockResolvedValue({ ok: true, count: 0 }),
	...overrides
});

describe('AccountSessionsState.fetch', () => {
	test('populates sessions on success', async () => {
		const sessions = [make_session({ id: 'sess-1' }), make_session({ id: 'sess-2' })];
		const rpc = make_rpc({ find: vi.fn().mockResolvedValueOnce({ sessions }) });
		const state = new AccountSessionsState({ get_rpc: () => rpc });

		await state.fetch();

		assert.strictEqual(state.sessions.length, 2);
		assert.strictEqual(state.sessions[0]!.id, 'sess-1');
		assert.strictEqual(state.load.loading, false);
		assert.strictEqual(state.load.error, null);
	});

	test('a superseded fetch does not overwrite the newer list', async () => {
		const kept = make_session({ id: 'sess-1' });
		const revoked = make_session({ id: 'sess-2' });
		const answers: Array<(output: AccountSessionFindOutput) => void> = [];
		const rpc = make_rpc({ find: () => new Promise((resolve) => answers.push(resolve)) });
		const state = new AccountSessionsState({ get_rpc: () => rpc });

		const older = state.fetch();
		const newer = state.fetch();
		answers[1]!({ sessions: [kept] });
		await newer;
		answers[0]!({ sessions: [kept, revoked] });
		await older;

		assert.deepStrictEqual(state.sessions, [kept]);
	});

	test('active_count reflects sessions length', async () => {
		const sessions = [
			make_session({ id: 's-1' }),
			make_session({ id: 's-2' }),
			make_session({ id: 's-3' })
		];
		const rpc = make_rpc({ find: vi.fn().mockResolvedValueOnce({ sessions }) });
		const state = new AccountSessionsState({ get_rpc: () => rpc });

		await state.fetch();

		assert.strictEqual(state.active_count, 3);
	});

	test('sets error on rpc rejection', async () => {
		const rpc = make_rpc({ find: vi.fn().mockRejectedValueOnce(rpc_error('unauthorized')) });
		const state = new AccountSessionsState({ get_rpc: () => rpc });

		await state.fetch();

		assert.strictEqual(request_error_code(state.load.error), 'unauthorized');
		assert.strictEqual(state.sessions.length, 0);
	});

	test('calls rpc.find', async () => {
		const rpc = make_rpc();
		const state = new AccountSessionsState({ get_rpc: () => rpc });
		await state.fetch();
		assert.strictEqual((rpc.find as ReturnType<typeof vi.fn>).mock.calls.length, 1);
	});
});

describe('AccountSessionsState.submit_revoke', () => {
	test('refetches sessions after successful revoke', async () => {
		const sessions_after = [make_session({ id: 'sess-2' })];
		const find = vi.fn().mockResolvedValueOnce({ sessions: sessions_after });
		const rpc = make_rpc({ find });
		const state = new AccountSessionsState({ get_rpc: () => rpc });
		state.sessions = [make_session({ id: 'sess-1' }), make_session({ id: 'sess-2' })];

		await state.submit_revoke(session_id('sess-1'));

		assert.strictEqual(state.sessions.length, 1);
		assert.strictEqual(state.sessions[0]!.id, 'sess-2');
		assert.deepStrictEqual((rpc.revoke as ReturnType<typeof vi.fn>).mock.calls[0]![0], {
			session_id: 'sess-1'
		});
	});

	test('does not refetch on revoke failure', async () => {
		const rpc = make_rpc({ revoke: vi.fn().mockRejectedValueOnce(rpc_error('not_found')) });
		const state = new AccountSessionsState({ get_rpc: () => rpc });
		state.sessions = [make_session({ id: 'sess-1' })];

		await state.submit_revoke(session_id('sess-1'));

		assert.strictEqual(request_error_code(state.revoke.error('sess-1')), 'not_found');
		assert.strictEqual((rpc.find as ReturnType<typeof vi.fn>).mock.calls.length, 0);
	});
});

describe('AccountSessionsState.submit_revoke_all', () => {
	test('clears sessions on success', async () => {
		const rpc = make_rpc();
		const state = new AccountSessionsState({ get_rpc: () => rpc });
		state.sessions = [make_session({ id: 'sess-1' }), make_session({ id: 'sess-2' })];

		await state.submit_revoke_all();

		assert.strictEqual(state.sessions.length, 0);
		assert.strictEqual(state.revoke_all.error, null);
	});

	test('a fetch in flight does not refill the list with revoked sessions', async () => {
		const listed = Promise.withResolvers<AccountSessionFindOutput>();
		const rpc = make_rpc({ find: () => listed.promise });
		const state = new AccountSessionsState({ get_rpc: () => rpc });

		const fetching = state.fetch();
		await state.submit_revoke_all();
		listed.resolve({ sessions: [make_session({ id: 'sess-1' })] });
		await fetching;

		assert.deepStrictEqual(state.sessions, []);
	});

	test('a revoke-all that fails leaves a fetch in flight running', async () => {
		const listed = Promise.withResolvers<AccountSessionFindOutput>();
		const rpc = make_rpc({
			find: () => listed.promise,
			revoke_all: vi.fn().mockRejectedValueOnce(rpc_error('server_error'))
		});
		const state = new AccountSessionsState({ get_rpc: () => rpc });

		const fetching = state.fetch();
		await state.submit_revoke_all();
		listed.resolve({ sessions: [make_session({ id: 'sess-1' })] });
		await fetching;

		assert.strictEqual(state.sessions.length, 1);
	});

	test('sets error on failure and does not clear sessions', async () => {
		const rpc = make_rpc({ revoke_all: vi.fn().mockRejectedValueOnce(rpc_error('server_error')) });
		const state = new AccountSessionsState({ get_rpc: () => rpc });
		state.sessions = [make_session({ id: 'sess-1' })];

		await state.submit_revoke_all();

		assert.strictEqual(request_error_code(state.revoke_all.error), 'server_error');
		assert.strictEqual(state.sessions.length, 1);
	});

	test('calls rpc.revoke_all', async () => {
		const rpc = make_rpc();
		const state = new AccountSessionsState({ get_rpc: () => rpc });
		await state.submit_revoke_all();
		assert.strictEqual((rpc.revoke_all as ReturnType<typeof vi.fn>).mock.calls.length, 1);
	});
});

describe('create_account_sessions_rpc_adapter', () => {
	test('each method calls its action through the api, passing the params on', async () => {
		const calls: Array<[string, unknown]> = [];
		const adapter = create_account_sessions_rpc_adapter({
			account_session_find: async () => {
				calls.push(['account_session_find', undefined]);
				return { sessions: [] };
			},
			account_session_revoke: async (input) => {
				calls.push(['account_session_revoke', input]);
				return { ok: true, revoked: true };
			},
			account_session_revoke_all: async () => {
				calls.push(['account_session_revoke_all', undefined]);
				return { ok: true, count: 0 };
			}
		});
		await adapter.find();
		await adapter.revoke({ session_id: session_id('s1') });
		await adapter.revoke_all();
		assert.deepEqual(calls, [
			['account_session_find', undefined],
			['account_session_revoke', { session_id: 's1' }],
			['account_session_revoke_all', undefined]
		]);
	});
});
