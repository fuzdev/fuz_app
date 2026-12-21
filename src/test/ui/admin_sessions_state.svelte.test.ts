// @vitest-environment jsdom

/**
 * Tests for `AdminSessionsState` — admin session overview UI state.
 *
 * Listing and the two revoke-all mutations both flow through the shared
 * `AdminAccountsRpc` adapter (`list_sessions` / `session_revoke_all` /
 * `token_revoke_all`).
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';

import { AdminSessionsState } from '#lib/ui/admin_sessions_state.svelte.ts';
import type { AdminAccountsRpc } from '#lib/ui/admin_accounts_state.svelte.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { make_offer } from './role_grant_offer_fixtures.ts';
import { make_admin_session as make_session } from './session_fixtures.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { request_error_code } from './async_test_helpers.ts';

const acct_1 = 'acct-1' as Uuid;

afterEach(() => {
	vi.restoreAllMocks();
});

const make_rpc = (overrides: Partial<AdminAccountsRpc> = {}): AdminAccountsRpc => ({
	list_accounts: vi.fn().mockResolvedValue({ accounts: [], grantable_roles: [] }),
	delete_account: vi.fn().mockResolvedValue({ ok: true, deleted: true }),
	undelete_account: vi.fn().mockResolvedValue({ ok: true, undeleted: true }),
	clear_lockout: vi.fn().mockResolvedValue({ ok: true }),
	list_sessions: vi.fn().mockResolvedValue({ items: [], next_cursor: null }),
	create_role_grant: vi.fn().mockResolvedValue({ offer: make_offer() }),
	revoke_role_grant: vi.fn().mockResolvedValue({ ok: true, revoked: true }),
	retract_offer: vi.fn().mockResolvedValue({ offer: make_offer() }),
	session_revoke_all: vi.fn().mockResolvedValue({ ok: true, count: 1 }),
	token_revoke_all: vi.fn().mockResolvedValue({ ok: true, count: 1 }),
	...overrides
});

const CURSOR_A = `v1.session_cd.2.${'a'.repeat(64)}`;

describe('AdminSessionsState.fetch_more', () => {
	test('appends the next page and follows its cursor to the last', async () => {
		const list_sessions = vi
			.fn()
			.mockResolvedValueOnce({ items: [make_session({ id: 'sess-a' })], next_cursor: CURSOR_A })
			.mockResolvedValueOnce({ items: [make_session({ id: 'sess-b' })], next_cursor: null });
		const rpc = make_rpc({ list_sessions });
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.pages.fetch();
		assert.isTrue(state.pages.has_more);
		await state.pages.fetch_more();

		assert.deepStrictEqual(list_sessions.mock.calls, [[], [{ cursor: CURSOR_A }]]);
		assert.deepStrictEqual(
			state.pages.items.map((s) => s.id),
			['sess-a', 'sess-b']
		);
		assert.isFalse(state.pages.has_more);
	});
});

describe('AdminSessionsState.fetch', () => {
	test('populates sessions on success', async () => {
		const sessions = [make_session({ id: 'sess-a' })];
		const rpc = make_rpc({
			list_sessions: vi.fn().mockResolvedValueOnce({ items: sessions, next_cursor: null })
		});
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.pages.fetch();

		assert.strictEqual(state.pages.items.length, 1);
		assert.strictEqual(state.pages.items[0]!.id, 'sess-a');
		assert.strictEqual(state.pages.list.error, null);
	});

	test('sets error on list slot when rpc rejects', async () => {
		const rpc = make_rpc({
			list_sessions: vi.fn().mockRejectedValueOnce(rpc_error('forbidden'))
		});
		const state = new AdminSessionsState({ get_rpc: () => rpc });
		await state.pages.fetch();
		assert.strictEqual(request_error_code(state.pages.list.error), 'forbidden');
	});

	test('active_count reflects sessions length', async () => {
		const sessions = [
			make_session({ id: 'a' }),
			make_session({ id: 'b' }),
			make_session({ id: 'c' })
		];
		const rpc = make_rpc({
			list_sessions: vi.fn().mockResolvedValueOnce({ items: sessions, next_cursor: null })
		});
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.pages.fetch();
		assert.strictEqual(state.active_count, 3);
	});

	test('loading is false after fetch', async () => {
		const rpc = make_rpc();
		const state = new AdminSessionsState({ get_rpc: () => rpc });
		await state.pages.fetch();
		assert.strictEqual(state.pages.list.loading, false);
	});

	test('calls rpc.list_sessions', async () => {
		const rpc = make_rpc();
		const state = new AdminSessionsState({ get_rpc: () => rpc });
		await state.pages.fetch();
		assert.strictEqual((rpc.list_sessions as ReturnType<typeof vi.fn>).mock.calls.length, 1);
	});
});

describe('AdminSessionsState.submit_revoke_sessions', () => {
	test("calls rpc.session_revoke_all with {account_id} and drops the account's rows", async () => {
		const other = 'acct-2' as Uuid;
		const sessions = [
			make_session({ id: 'a', account_id: acct_1 }),
			make_session({ id: 'b', account_id: other })
		];
		const rpc = make_rpc({
			list_sessions: vi.fn().mockResolvedValueOnce({ items: sessions, next_cursor: CURSOR_A })
		});
		const state = new AdminSessionsState({ get_rpc: () => rpc });
		await state.pages.fetch();

		await state.submit_revoke_sessions(acct_1);

		assert.deepStrictEqual((rpc.session_revoke_all as ReturnType<typeof vi.fn>).mock.calls[0]![0], {
			account_id: acct_1
		});
		assert.deepStrictEqual(
			state.pages.items.map((s) => s.id),
			['b']
		);
		assert.strictEqual(state.pages.next_cursor, CURSOR_A, 'the loaded pages stay');
		assert.strictEqual((rpc.list_sessions as ReturnType<typeof vi.fn>).mock.calls.length, 1);
		assert.strictEqual(state.revoke_sessions.error(acct_1), null);
	});

	test('sets error on revoke_sessions slot when rpc rejects, does not refetch', async () => {
		const rpc = make_rpc();
		(rpc.session_revoke_all as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			rpc_error('server_error')
		);
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.submit_revoke_sessions(acct_1);

		assert.strictEqual(request_error_code(state.revoke_sessions.error(acct_1)), 'server_error');
		assert.ok(!state.revoke_sessions.loading(acct_1));
		assert.strictEqual((rpc.list_sessions as ReturnType<typeof vi.fn>).mock.calls.length, 0);
	});

	test('tracks revoking state via revoke_sessions.loading(account_id)', async () => {
		let resolve_fn: (v: { ok: true; count: number }) => void;
		const rpc = make_rpc();
		(rpc.session_revoke_all as ReturnType<typeof vi.fn>).mockReturnValueOnce(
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
	test('calls rpc.token_revoke_all with {account_id}, leaving the sessions listed', async () => {
		const rpc = make_rpc();
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.submit_revoke_tokens(acct_1);

		assert.deepStrictEqual((rpc.token_revoke_all as ReturnType<typeof vi.fn>).mock.calls[0]![0], {
			account_id: acct_1
		});
		assert.strictEqual(
			(rpc.list_sessions as ReturnType<typeof vi.fn>).mock.calls.length,
			0,
			'a token revoke changes no session row'
		);
		assert.strictEqual(state.revoke_tokens.error(acct_1), null);
	});

	test('sets error on revoke_tokens slot when rpc rejects', async () => {
		const rpc = make_rpc();
		(rpc.token_revoke_all as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			rpc_error('server_error')
		);
		const state = new AdminSessionsState({ get_rpc: () => rpc });

		await state.submit_revoke_tokens(acct_1);

		assert.strictEqual(request_error_code(state.revoke_tokens.error(acct_1)), 'server_error');
		assert.ok(!state.revoke_tokens.loading(acct_1));
	});

	test('tracks revoking state via revoke_tokens.loading(account_id)', async () => {
		let resolve_fn: (v: { ok: true; count: number }) => void;
		const rpc = make_rpc();
		(rpc.token_revoke_all as ReturnType<typeof vi.fn>).mockReturnValueOnce(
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
