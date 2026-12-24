// @vitest-environment jsdom

/**
 * Tests for `AdminAccountsState` — admin account management UI state.
 *
 * Every operation (list, grant, revoke, retract) flows through the
 * `AdminAccountsRpc` adapter via a dedicated `AsyncSlot`.
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';

import { AdminAccountsState, can_offer_global_role } from '#lib/ui/admin_accounts_state.svelte.ts';
import type { AdminAccountEntryJson } from '#lib/auth/account_schema.ts';
import type { AdminAccountFindOutput } from '#lib/auth/admin_action_specs.ts';
import type { RoleGrantOfferJson } from '#lib/auth/role_grant_offer_schema.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { make_offer } from './role_grant_offer_fixtures.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { request_error_code } from './async_test_helpers.ts';
import { make_admin_accounts_rpc } from './admin_accounts_rpc_stub.ts';

// Test fixtures — narrow `AdminAccountsRpc` requires `Uuid`-branded ids.
const acct_1 = 'acct-1' as Uuid;
const actor_42 = 'actor-42' as Uuid;
const role_grant_1 = 'role_grant-1' as Uuid;
const role_grant_xyz = 'role_grant-xyz' as Uuid;
const offer_1 = 'offer-1' as Uuid;
const offer_abc = 'offer-abc' as Uuid;

const empty_listing = { accounts: [], grantable_roles: [] };

afterEach(() => {
	vi.restoreAllMocks();
});

describe('AdminAccountsState.fetch', () => {
	test('populates accounts and grantable_roles on success', async () => {
		const accounts: Array<AdminAccountEntryJson> = [
			{
				account: {
					id: 'acct-1',
					username: 'alice',
					email: null,
					email_verified: false,
					created_at: '2026-01-01'
				} as AdminAccountEntryJson['account'],
				actor: { id: 'actor-1' as Uuid, name: 'alice' },
				role_grants: [
					{
						id: 'p-1',
						role: 'admin',
						created_at: '2026-01-01'
					} as AdminAccountEntryJson['role_grants'][number]
				],
				pending_offers: []
			}
		];
		const grantable_roles = ['admin', 'moderator'];
		const rpc = make_admin_accounts_rpc({
			find_accounts: vi.fn().mockResolvedValueOnce({ accounts, grantable_roles })
		});
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.fetch();

		assert.strictEqual(state.accounts.length, 1);
		assert.strictEqual(state.accounts[0]!.account.username, 'alice');
		assert.deepStrictEqual(state.grantable_roles, ['admin', 'moderator']);
		assert.strictEqual(state.load.error, null);
	});

	test('a superseded fetch does not overwrite the newer listing', async () => {
		const live = { account: { id: 'a' } } as AdminAccountEntryJson;
		const deleted = { account: { id: 'b' } } as AdminAccountEntryJson;
		const answers: Array<(output: AdminAccountFindOutput) => void> = [];
		const rpc = make_admin_accounts_rpc({
			find_accounts: () => new Promise((resolve) => answers.push(resolve))
		});
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		const shown = state.set_show_deleted(true);
		const hidden = state.set_show_deleted(false);
		answers[1]!({ accounts: [live], grantable_roles: ['admin'] });
		await hidden;
		answers[0]!({ accounts: [live, deleted], grantable_roles: [] });
		await shown;

		assert.deepStrictEqual(state.accounts, [live]);
		assert.deepStrictEqual(state.grantable_roles, ['admin']);
	});

	test('account_count reflects accounts length', async () => {
		const accounts = [
			{
				account: { id: 'a', username: 'a' },
				actor: { id: 'x' },
				role_grants: [],
				pending_offers: []
			},
			{
				account: { id: 'b', username: 'b' },
				actor: { id: 'y' },
				role_grants: [],
				pending_offers: []
			}
		] as unknown as Array<AdminAccountEntryJson>;
		const rpc = make_admin_accounts_rpc({
			find_accounts: vi.fn().mockResolvedValueOnce({ accounts, grantable_roles: [] })
		});
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.fetch();

		assert.strictEqual(state.account_count, 2);
	});

	test('loading is false after fetch', async () => {
		const rpc = make_admin_accounts_rpc();
		const state = new AdminAccountsState({ get_rpc: () => rpc });
		await state.fetch();
		assert.strictEqual(state.load.loading, false);
	});

	test('sets error on load slot when rpc rejects', async () => {
		const rpc = make_admin_accounts_rpc({
			find_accounts: vi.fn().mockRejectedValueOnce(rpc_error('forbidden'))
		});
		const state = new AdminAccountsState({ get_rpc: () => rpc });
		await state.fetch();
		assert.strictEqual(request_error_code(state.load.error), 'forbidden');
	});

	test('calls rpc.find_accounts', async () => {
		const rpc = make_admin_accounts_rpc();
		const state = new AdminAccountsState({ get_rpc: () => rpc });
		await state.fetch();
		assert.strictEqual((rpc.find_accounts as ReturnType<typeof vi.fn>).mock.calls.length, 1);
	});
});

describe('AdminAccountsState.submit_grant', () => {
	test('calls rpc.create_role_grant with {to_account_id, role} and refetches', async () => {
		const rpc = make_admin_accounts_rpc();
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		const offer = await state.submit_grant(acct_1, 'admin');

		assert.ok(offer);
		assert.strictEqual(state.grant.error('acct-1:admin'), null);
		assert.deepStrictEqual((rpc.create_role_grant as ReturnType<typeof vi.fn>).mock.calls[0]![0], {
			to_account_id: acct_1,
			role: 'admin'
		});
		assert.strictEqual((rpc.find_accounts as ReturnType<typeof vi.fn>).mock.calls.length, 1);
	});

	test('sets error on grant slot when rpc rejects, does not refetch', async () => {
		const rpc = make_admin_accounts_rpc();
		(rpc.create_role_grant as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			rpc_error('role_not_web_grantable')
		);
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		const offer = await state.submit_grant(acct_1, 'keeper');
		assert.strictEqual(offer, undefined);
		assert.strictEqual(
			request_error_code(state.grant.error('acct-1:keeper')),
			'role_not_web_grantable'
		);
		assert.strictEqual((rpc.find_accounts as ReturnType<typeof vi.fn>).mock.calls.length, 0);
	});

	test('tracks granting state via grant.loading(key)', async () => {
		let resolve_fn: (v: { offer: RoleGrantOfferJson }) => void;
		const rpc = make_admin_accounts_rpc();
		(rpc.create_role_grant as ReturnType<typeof vi.fn>).mockReturnValueOnce(
			new Promise<{ offer: RoleGrantOfferJson }>((resolve) => {
				resolve_fn = resolve;
			})
		);

		const state = new AdminAccountsState({ get_rpc: () => rpc });
		const grant_promise = state.submit_grant(acct_1, 'admin');
		assert.ok(state.grant.loading('acct-1:admin'));
		resolve_fn!({ offer: make_offer() });
		await grant_promise;
		assert.ok(!state.grant.loading('acct-1:admin'));
	});

	test('forwards to_actor_id to rpc.create_role_grant when supplied', async () => {
		const target_actor = 'actor-target' as Uuid;
		const rpc = make_admin_accounts_rpc();
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.submit_grant(acct_1, 'admin', target_actor);

		assert.deepStrictEqual((rpc.create_role_grant as ReturnType<typeof vi.fn>).mock.calls[0]![0], {
			to_account_id: acct_1,
			role: 'admin',
			to_actor_id: target_actor
		});
	});

	test('grant.loading uses 3-segment shape for actor-grain offers', async () => {
		const target_actor = 'actor-target' as Uuid;
		let resolve_fn: (v: { offer: RoleGrantOfferJson }) => void;
		const rpc = make_admin_accounts_rpc();
		(rpc.create_role_grant as ReturnType<typeof vi.fn>).mockReturnValueOnce(
			new Promise<{ offer: RoleGrantOfferJson }>((resolve) => {
				resolve_fn = resolve;
			})
		);

		const state = new AdminAccountsState({ get_rpc: () => rpc });
		const grant_promise = state.submit_grant(acct_1, 'admin', target_actor);
		assert.ok(state.grant.loading(`acct-1:admin:${target_actor}`));
		assert.ok(
			!state.grant.loading('acct-1:admin'),
			'account-grain key must not collide with the actor-grain key'
		);
		resolve_fn!({ offer: make_offer() });
		await grant_promise;
		assert.ok(!state.grant.loading(`acct-1:admin:${target_actor}`));
	});
});

describe('AdminAccountsState.submit_revoke', () => {
	test('calls rpc.revoke_role_grant with {actor_id, role_grant_id, reason} and refetches', async () => {
		const rpc = make_admin_accounts_rpc();
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.submit_revoke(actor_42, role_grant_xyz, 'misuse');

		assert.strictEqual(state.revoke.error(role_grant_xyz), null);
		const args = (rpc.revoke_role_grant as ReturnType<typeof vi.fn>).mock.calls[0]![0];
		assert.deepStrictEqual(args, {
			actor_id: actor_42,
			role_grant_id: role_grant_xyz,
			reason: 'misuse'
		});
		assert.strictEqual((rpc.find_accounts as ReturnType<typeof vi.fn>).mock.calls.length, 1);
	});

	test('reason defaults to null when omitted', async () => {
		const rpc = make_admin_accounts_rpc();
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.submit_revoke(actor_42, role_grant_xyz);
		const args = (rpc.revoke_role_grant as ReturnType<typeof vi.fn>).mock.calls[0]![0];
		assert.strictEqual(args.reason, null);
	});

	test('sets error on revoke slot when rpc rejects', async () => {
		const rpc = make_admin_accounts_rpc();
		(rpc.revoke_role_grant as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			rpc_error('role_grant_not_found')
		);
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.submit_revoke(actor_42, role_grant_xyz);
		assert.strictEqual(
			request_error_code(state.revoke.error(role_grant_xyz)),
			'role_grant_not_found'
		);
		assert.strictEqual((rpc.find_accounts as ReturnType<typeof vi.fn>).mock.calls.length, 0);
	});

	test('tracks revoking state via revoke.loading(role_grant_id)', async () => {
		let resolve_fn: (v: { ok: true; revoked: true }) => void;
		const rpc = make_admin_accounts_rpc();
		(rpc.revoke_role_grant as ReturnType<typeof vi.fn>).mockReturnValueOnce(
			new Promise<{ ok: true; revoked: true }>((resolve) => {
				resolve_fn = resolve;
			})
		);

		const state = new AdminAccountsState({ get_rpc: () => rpc });
		const revoke_promise = state.submit_revoke(actor_42, role_grant_1);
		assert.ok(state.revoke.loading(role_grant_1));
		resolve_fn!({ ok: true, revoked: true });
		await revoke_promise;
		assert.ok(!state.revoke.loading(role_grant_1));
	});
});

describe('AdminAccountsState.submit_retract', () => {
	test('calls rpc.retract_offer and refetches', async () => {
		const rpc = make_admin_accounts_rpc();
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.submit_retract(offer_abc);

		assert.deepStrictEqual((rpc.retract_offer as ReturnType<typeof vi.fn>).mock.calls[0]![0], {
			offer_id: offer_abc
		});
		assert.strictEqual((rpc.find_accounts as ReturnType<typeof vi.fn>).mock.calls.length, 1);
		assert.strictEqual(state.retract.error(offer_abc), null);
	});

	test('sets error on retract slot when rpc rejects, does not refetch', async () => {
		const rpc = make_admin_accounts_rpc();
		(rpc.retract_offer as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			rpc_error('role_grant_offer_not_found')
		);
		const state = new AdminAccountsState({ get_rpc: () => rpc });
		await state.submit_retract(offer_1);
		assert.strictEqual(
			request_error_code(state.retract.error(offer_1)),
			'role_grant_offer_not_found'
		);
		assert.strictEqual((rpc.find_accounts as ReturnType<typeof vi.fn>).mock.calls.length, 0);
	});

	test('tracks retracting state via retract.loading(offer_id)', async () => {
		let resolve_fn: (v: { ok: true }) => void;
		const rpc = make_admin_accounts_rpc();
		(rpc.retract_offer as ReturnType<typeof vi.fn>).mockReturnValueOnce(
			new Promise<{ ok: true }>((resolve) => {
				resolve_fn = resolve;
			})
		);

		const state = new AdminAccountsState({ get_rpc: () => rpc });
		const retract_promise = state.submit_retract(offer_1);
		assert.ok(state.retract.loading(offer_1));
		resolve_fn!({ ok: true });
		await retract_promise;
		assert.ok(!state.retract.loading(offer_1));
	});
});

describe('AdminAccountsState account lifecycle', () => {
	test('submit_delete calls account_delete and refetches', async () => {
		const find = vi.fn().mockResolvedValue(empty_listing);
		const delete_account = vi.fn().mockResolvedValue({ ok: true, deleted: true });
		const rpc = make_admin_accounts_rpc({ find_accounts: find, delete_account });
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.submit_delete(acct_1);

		assert.deepStrictEqual(delete_account.mock.calls[0], [{ account_id: acct_1 }]);
		assert.ok(state.soft_delete.succeeded(acct_1));
		// Refetched after success.
		assert.strictEqual(find.mock.calls.length, 1);
	});

	test('delete_account requires a Uuid account_id, since the empty input deletes the caller', () => {
		const rpc = make_admin_accounts_rpc();
		// never called — the expected errors are the assertions
		const unused = (): unknown => [
			// @ts-expect-error the empty input deletes the caller
			rpc.delete_account({}),
			// @ts-expect-error so does a null `account_id`
			rpc.delete_account({ account_id: null }),
			// @ts-expect-error and an omitted one
			rpc.delete_account({ account_id: undefined }),
			rpc.delete_account({ account_id: acct_1 })
		];
		assert.typeOf(unused, 'function');
	});

	test('submit_undelete calls account_undelete and refetches', async () => {
		const find = vi.fn().mockResolvedValue(empty_listing);
		const undelete_account = vi.fn().mockResolvedValue({ ok: true, undeleted: true });
		const rpc = make_admin_accounts_rpc({ find_accounts: find, undelete_account });
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.submit_undelete(acct_1);

		assert.deepStrictEqual(undelete_account.mock.calls[0], [{ account_id: acct_1 }]);
		assert.ok(state.undelete.succeeded(acct_1));
		assert.strictEqual(find.mock.calls.length, 1);
	});

	test('submit_lockout_clear calls account_lockout_clear without refetching', async () => {
		const find = vi.fn().mockResolvedValue(empty_listing);
		const clear_lockout = vi.fn().mockResolvedValue({ ok: true });
		const rpc = make_admin_accounts_rpc({ find_accounts: find, clear_lockout });
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.submit_lockout_clear(acct_1);

		assert.deepStrictEqual(clear_lockout.mock.calls[0], [{ account_id: acct_1 }]);
		assert.ok(state.lockout_clear.succeeded(acct_1));
		assert.strictEqual(find.mock.calls.length, 0);
	});

	test('set_show_deleted threads include_deleted into the listing and refetches', async () => {
		const find = vi.fn().mockResolvedValue(empty_listing);
		const rpc = make_admin_accounts_rpc({ find_accounts: find });
		const state = new AdminAccountsState({ get_rpc: () => rpc });

		await state.set_show_deleted(true);

		assert.ok(state.show_deleted);
		assert.deepStrictEqual(find.mock.calls[0], [{ include_deleted: true }]);
		// Idempotent: same value doesn't refetch.
		await state.set_show_deleted(true);
		assert.strictEqual(find.mock.calls.length, 1);
	});
});

describe('can_offer_global_role', () => {
	const NOW = new Date('2026-06-01T12:00:00Z');
	const scope = '11111111-1111-4111-8111-111111111111' as Uuid;

	const make_grant = (
		role: string,
		scope_id: Uuid | null,
		expires_at: string | null = null
	): AdminAccountEntryJson['role_grants'][number] => ({
		id: role_grant_1,
		role,
		scope_kind: scope_id === null ? null : 'classroom',
		scope_id,
		created_at: '2026-01-01T00:00:00Z',
		expires_at,
		granted_by: null
	});

	const make_pending_offer = (
		role: string,
		scope_id: Uuid | null
	): AdminAccountEntryJson['pending_offers'][number] => ({
		id: offer_1,
		role,
		scope_kind: scope_id === null ? null : 'classroom',
		scope_id,
		from_actor_id: actor_42,
		from_username: 'admin',
		created_at: '2026-01-01T00:00:00Z',
		expires_at: '2026-12-01T00:00:00Z'
	});

	test('offers a role the account has no grant or offer of', () => {
		assert.strictEqual(
			can_offer_global_role({ role_grants: [], pending_offers: [] }, 'teacher', NOW),
			true
		);
		assert.strictEqual(
			can_offer_global_role(
				{ role_grants: [make_grant('admin', null)], pending_offers: [] },
				'teacher',
				NOW
			),
			true
		);
	});

	test('a global grant of the role rules the offer out', () => {
		assert.strictEqual(
			can_offer_global_role(
				{ role_grants: [make_grant('teacher', null)], pending_offers: [] },
				'teacher',
				NOW
			),
			false
		);
	});

	test('a scoped grant of the role does not', () => {
		assert.strictEqual(
			can_offer_global_role(
				{ role_grants: [make_grant('teacher', scope)], pending_offers: [] },
				'teacher',
				NOW
			),
			true
		);
	});

	test('a pending global offer of the role rules the offer out', () => {
		assert.strictEqual(
			can_offer_global_role(
				{ role_grants: [], pending_offers: [make_pending_offer('teacher', null)] },
				'teacher',
				NOW
			),
			false
		);
	});

	test('a pending scoped offer of the role does not', () => {
		assert.strictEqual(
			can_offer_global_role(
				{ role_grants: [], pending_offers: [make_pending_offer('teacher', scope)] },
				'teacher',
				NOW
			),
			true
		);
	});

	test('an expired global grant does not rule the offer out', () => {
		assert.strictEqual(
			can_offer_global_role(
				{ role_grants: [make_grant('teacher', null, '2026-05-01T00:00:00Z')], pending_offers: [] },
				'teacher',
				NOW
			),
			true
		);
	});
});
