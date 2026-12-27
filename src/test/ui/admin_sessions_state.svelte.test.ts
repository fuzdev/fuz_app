// @vitest-environment jsdom

/**
 * Tests for `AdminSessionsState` — admin session overview UI state.
 *
 * Listing and the two revoke-all mutations both flow through the shared
 * `AdminAccountsRpc` adapter (`find_sessions` / `revoke_all_sessions` /
 * `revoke_all_tokens`).
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';

import { AdminSessionsState } from '#lib/ui/admin_sessions_state.svelte.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { make_admin_session as make_session } from './session_fixtures.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { request_error_code } from './async_test_helpers.ts';
import { make_admin_accounts_rpc } from './admin_accounts_rpc_stub.ts';

const acct_1 = 'acct-1' as Uuid;

afterEach(() => {
	vi.restoreAllMocks();
});

const CURSOR_A = `v1.session_cd.2.${'a'.repeat(64)}`;

describe('AdminSessionsState.fetch_more', () => {
	test('appends the next page and follows its cursor to the last', async () => {
		const find_sessions = vi
			.fn()
			.mockResolvedValueOnce({ rows: [make_session({ id: 'sess-a' })], next_cursor: CURSOR_A })
			.mockResolvedValueOnce({ rows: [make_session({ id: 'sess-b' })], next_cursor: null });
		const rpc = make_admin_accounts_rpc({ find_sessions });
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.pages.fetch();
		assert.isTrue(state.pages.has_more);
		await state.pages.fetch_more();

		assert.deepStrictEqual(find_sessions.mock.calls, [[], [{ cursor: CURSOR_A }]]);
		assert.deepStrictEqual(
			state.pages.rows.map((s) => s.id),
			['sess-a', 'sess-b']
		);
		assert.isFalse(state.pages.has_more);
	});
});

describe('AdminSessionsState.fetch', () => {
	test('populates sessions on success', async () => {
		const sessions = [make_session({ id: 'sess-a' })];
		const rpc = make_admin_accounts_rpc({
			find_sessions: vi.fn().mockResolvedValueOnce({ rows: sessions, next_cursor: null })
		});
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.pages.fetch();

		assert.strictEqual(state.pages.rows.length, 1);
		assert.strictEqual(state.pages.rows[0]!.id, 'sess-a');
		assert.strictEqual(state.pages.load.error, null);
	});

	test('sets error on load slot when rpc rejects', async () => {
		const rpc = make_admin_accounts_rpc({
			find_sessions: vi.fn().mockRejectedValueOnce(rpc_error('forbidden'))
		});
		const state = new AdminSessionsState({ get_rpc: () => rpc });
		await state.pages.fetch();
		assert.strictEqual(request_error_code(state.pages.load.error), 'forbidden');
	});

	test('active_count reflects sessions length', async () => {
		const sessions = [
			make_session({ id: 'a' }),
			make_session({ id: 'b' }),
			make_session({ id: 'c' })
		];
		const rpc = make_admin_accounts_rpc({
			find_sessions: vi.fn().mockResolvedValueOnce({ rows: sessions, next_cursor: null })
		});
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.pages.fetch();
		assert.strictEqual(state.active_count, 3);
	});

	test('loading is false after fetch', async () => {
		const rpc = make_admin_accounts_rpc();
		const state = new AdminSessionsState({ get_rpc: () => rpc });
		await state.pages.fetch();
		assert.strictEqual(state.pages.load.loading, false);
	});

	test('calls rpc.find_sessions', async () => {
		const rpc = make_admin_accounts_rpc();
		const state = new AdminSessionsState({ get_rpc: () => rpc });
		await state.pages.fetch();
		assert.strictEqual((rpc.find_sessions as ReturnType<typeof vi.fn>).mock.calls.length, 1);
	});
});

describe('AdminSessionsState.submit_revoke_sessions', () => {
	test("calls rpc.revoke_all_sessions with {account_id} and drops the account's rows", async () => {
		const other = 'acct-2' as Uuid;
		const sessions = [
			make_session({ id: 'a', account_id: acct_1 }),
			make_session({ id: 'b', account_id: other })
		];
		const rpc = make_admin_accounts_rpc({
			find_sessions: vi.fn().mockResolvedValueOnce({ rows: sessions, next_cursor: CURSOR_A })
		});
		const state = new AdminSessionsState({ get_rpc: () => rpc });
		await state.pages.fetch();

		await state.submit_revoke_sessions(acct_1);

		assert.deepStrictEqual(
			(rpc.revoke_all_sessions as ReturnType<typeof vi.fn>).mock.calls[0]![0],
			{
				account_id: acct_1
			}
		);
		assert.deepStrictEqual(
			state.pages.rows.map((s) => s.id),
			['b']
		);
		assert.strictEqual(state.pages.next_cursor, CURSOR_A, 'the loaded pages stay');
		assert.strictEqual((rpc.find_sessions as ReturnType<typeof vi.fn>).mock.calls.length, 1);
		assert.strictEqual(state.revoke_sessions.error(acct_1), null);
	});

	test('sets error on revoke_sessions slot when rpc rejects, does not refetch', async () => {
		const rpc = make_admin_accounts_rpc();
		(rpc.revoke_all_sessions as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			rpc_error('server_error')
		);
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.submit_revoke_sessions(acct_1);

		assert.strictEqual(request_error_code(state.revoke_sessions.error(acct_1)), 'server_error');
		assert.ok(!state.revoke_sessions.loading(acct_1));
		assert.strictEqual((rpc.find_sessions as ReturnType<typeof vi.fn>).mock.calls.length, 0);
	});

	test('tracks revoking state via revoke_sessions.loading(account_id)', async () => {
		let resolve_fn: (v: { ok: true; count: number }) => void;
		const rpc = make_admin_accounts_rpc();
		(rpc.revoke_all_sessions as ReturnType<typeof vi.fn>).mockReturnValueOnce(
			new Promise<{ ok: true; count: number }>((resolve) => {
				resolve_fn = resolve;
			})
		);
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		const revoke_promise = state.submit_revoke_sessions(acct_1);
		assert.ok(state.revoke_sessions.loading(acct_1));
		resolve_fn!({ ok: true, count: 1 });
		await revoke_promise;
		assert.ok(!state.revoke_sessions.loading(acct_1));
	});
});

describe('AdminSessionsState.submit_revoke_tokens', () => {
	test('calls rpc.revoke_all_tokens with {account_id}, leaving the sessions listed', async () => {
		const rpc = make_admin_accounts_rpc();
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.submit_revoke_tokens(acct_1);

		assert.deepStrictEqual((rpc.revoke_all_tokens as ReturnType<typeof vi.fn>).mock.calls[0]![0], {
			account_id: acct_1
		});
		assert.strictEqual(
			(rpc.find_sessions as ReturnType<typeof vi.fn>).mock.calls.length,
			0,
			'a token revoke changes no session row'
		);
		assert.strictEqual(state.revoke_tokens.error(acct_1), null);
	});

	test('sets error on revoke_tokens slot when rpc rejects', async () => {
		const rpc = make_admin_accounts_rpc();
		(rpc.revoke_all_tokens as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			rpc_error('server_error')
		);
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.submit_revoke_tokens(acct_1);

		assert.strictEqual(request_error_code(state.revoke_tokens.error(acct_1)), 'server_error');
		assert.ok(!state.revoke_tokens.loading(acct_1));
	});

	test('tracks revoking state via revoke_tokens.loading(account_id)', async () => {
		let resolve_fn: (v: { ok: true; count: number }) => void;
		const rpc = make_admin_accounts_rpc();
		(rpc.revoke_all_tokens as ReturnType<typeof vi.fn>).mockReturnValueOnce(
			new Promise<{ ok: true; count: number }>((resolve) => {
				resolve_fn = resolve;
			})
		);
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		const revoke_promise = state.submit_revoke_tokens(acct_1);
		assert.ok(state.revoke_tokens.loading(acct_1));
		resolve_fn!({ ok: true, count: 1 });
		await revoke_promise;
		assert.ok(!state.revoke_tokens.loading(acct_1));
	});
});
