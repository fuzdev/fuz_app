/**
 * A stub `AdminAccountsRpc`, which both admin state classes take.
 *
 * @module
 */

import { vi } from 'vitest';

import type { AdminAccountsRpc } from '#lib/ui/admin_accounts_state.svelte.ts';

import { make_offer } from './role_grant_offer_fixtures.ts';

/** An `AdminAccountsRpc` whose methods succeed with empty results; override any. */
export const make_admin_accounts_rpc = (
	overrides: Partial<AdminAccountsRpc> = {}
): AdminAccountsRpc => ({
	find_accounts: vi.fn().mockResolvedValue({ accounts: [], grantable_roles: [] }),
	delete_account: vi.fn().mockResolvedValue({ ok: true, deleted: true }),
	undelete_account: vi.fn().mockResolvedValue({ ok: true, undeleted: true }),
	clear_lockout: vi.fn().mockResolvedValue({ ok: true }),
	find_sessions: vi.fn().mockResolvedValue({ rows: [], next_cursor: null }),
	create_role_grant: vi.fn().mockResolvedValue({ offer: make_offer() }),
	revoke_role_grant: vi.fn().mockResolvedValue({ ok: true, revoked: true }),
	retract_offer: vi.fn().mockResolvedValue({ offer: make_offer() }),
	revoke_all_sessions: vi.fn().mockResolvedValue({ ok: true, count: 1 }),
	revoke_all_tokens: vi.fn().mockResolvedValue({ ok: true, count: 1 }),
	...overrides
});
