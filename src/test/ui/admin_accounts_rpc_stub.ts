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
