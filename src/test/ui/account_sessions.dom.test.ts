// @vitest-environment jsdom

/**
 * Client-mount tests for `AccountSessions` — the current session reads
 * `current` and logs out in place of a revoke, `revoke all` waits for a
 * confirm, and only a revoke-all that succeeded logs out.
 *
 * @module
 */

import { describe, test, assert, vi, beforeAll, afterAll } from 'vitest';

import type { AccountSessionsRpc } from '#lib/ui/account_sessions_state.svelte.ts';
import type { AuthState } from '#lib/ui/auth_state.svelte.ts';
import AccountSessionsHarness from './AccountSessionsHarness.svelte';
import { make_auth_session } from './session_fixtures.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { settle, use_dom_mounts } from './dom_test_helpers.ts';

// vitest resolves the server builds, which can't mount — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);

// jsdom has no Web Animations, and the popover's transition calls `animate`:
// a stub that finishes at once
const original_animate = Element.prototype.animate as typeof Element.prototype.animate | undefined;
beforeAll(() => {
	Element.prototype.animate = function (): Animation {
		const animation = {
			cancel: () => {},
			finish: () => {},
			currentTime: 0,
			onfinish: null as (() => void) | null
		};
		queueMicrotask(() => animation.onfinish?.());
		return animation as unknown as Animation;
	};
});
afterAll(() => {
	if (original_animate) Element.prototype.animate = original_animate;
	else delete (Element.prototype as { animate?: unknown }).animate;
});

const { mount_settled } = use_dom_mounts();

const sessions = [
	make_auth_session({ id: 'sess-current', is_current: true }),
	make_auth_session({ id: 'sess-other' })
];

const make_rpc = (overrides: Partial<AccountSessionsRpc> = {}): AccountSessionsRpc => ({
	find: vi.fn(async () => ({ sessions })),
	revoke: vi.fn(async () => ({ ok: true as const, revoked: true })),
	revoke_all: vi.fn(async () => ({ ok: true as const, count: 2 })),
	...overrides
});

/** Mount over an `AuthState` whose `logout` answers `logged_out`. */
const mount_sessions = async (
	rpc: AccountSessionsRpc,
	logged_out = true
): Promise<{
	target: HTMLElement;
	logout: ReturnType<typeof vi.fn>;
	check_session: ReturnType<typeof vi.fn>;
}> => {
	const logout = vi.fn(async () => logged_out);
	const check_session = vi.fn(async () => {});
	const auth_state = { logout, check_session } as unknown as AuthState;
	const target = await mount_settled(AccountSessionsHarness, { rpc, auth_state });
	return { target, logout, check_session };
};

const button_by_text = (root: ParentNode, text: string): HTMLButtonElement => {
	const button = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
		(b) => b.textContent?.trim() === text
	);
	assert.ok(button, `no "${text}" button`);
	return button;
};

const rows = (target: HTMLElement): Array<HTMLElement> =>
	Array.from(target.querySelectorAll<HTMLElement>('.datatable-row'));

/** Open `revoke all`'s popover and press its confirm. */
const confirm_revoke_all = async (target: HTMLElement): Promise<void> => {
	button_by_text(target, 'revoke all').click();
	await settle();
	const confirm = document.querySelector<HTMLButtonElement>(
		'button[aria-label="confirm revoke all sessions"]'
	);
	assert.ok(confirm, 'the revoke-all confirm opens');
	confirm.click();
	await settle();
};

describe('AccountSessions', () => {
	test('the current session reads current and logs out instead of revoking', async () => {
		const rpc = make_rpc();
		const { target, logout } = await mount_sessions(rpc);
		const [current_row, other_row] = rows(target);
		assert.ok(current_row && other_row);
		assert.include(current_row.textContent, 'current');
		assert.notInclude(other_row.textContent, 'current');

		button_by_text(current_row, 'log out').click();
		await settle();
		assert.strictEqual(logout.mock.calls.length, 1);
		assert.strictEqual(vi.mocked(rpc.revoke).mock.calls.length, 0);

		button_by_text(other_row, 'revoke').click();
		await settle();
		assert.deepStrictEqual(vi.mocked(rpc.revoke).mock.calls[0]?.[0], { session_id: 'sess-other' });
		assert.strictEqual(logout.mock.calls.length, 1, 'revoking another session stays logged in');
	});

	test('revoke all waits for its confirm, then logs out', async () => {
		const rpc = make_rpc();
		const { target, logout, check_session } = await mount_sessions(rpc);

		button_by_text(target, 'revoke all').click();
		await settle();
		assert.strictEqual(vi.mocked(rpc.revoke_all).mock.calls.length, 0, 'the trigger only asks');
		// close it again so the next open starts from a closed popover
		button_by_text(target, 'revoke all').click();
		await settle();

		await confirm_revoke_all(target);
		assert.strictEqual(vi.mocked(rpc.revoke_all).mock.calls.length, 1);
		assert.strictEqual(logout.mock.calls.length, 1);
		assert.strictEqual(check_session.mock.calls.length, 0, 'the logout signed the tab out');
	});

	test('a revoke all whose logout fails checks the session, which signs the tab out', async () => {
		const { target, logout, check_session } = await mount_sessions(make_rpc(), false);

		await confirm_revoke_all(target);
		assert.strictEqual(logout.mock.calls.length, 1);
		assert.strictEqual(check_session.mock.calls.length, 1);
	});

	test('a failed revoke all stays logged in and shows the error', async () => {
		const rpc = make_rpc({
			revoke_all: vi.fn(async () => {
				throw rpc_error('revoke_all_failed', JSONRPC_ERROR_CODES.internal_error);
			})
		});
		const { target, logout, check_session } = await mount_sessions(rpc);

		await confirm_revoke_all(target);
		assert.strictEqual(logout.mock.calls.length, 0);
		assert.strictEqual(check_session.mock.calls.length, 0);
		assert.include(target.textContent, 'Something went wrong. (revoke_all_failed)');
	});
});
