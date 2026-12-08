// @vitest-environment jsdom

/**
 * Every fuz_app component that shows a failed request words it through
 * `format_request_error` — a category message and the refusal's code, in the
 * labels' language — and never shows the server's prose or an object's
 * `[object Object]`.
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';
import { flushSync, mount, unmount, type Component } from 'svelte';

import AccountSessions from '#lib/ui/AccountSessions.svelte';
import AdminAccounts from '#lib/ui/AdminAccounts.svelte';
import AdminAuditLog from '#lib/ui/AdminAuditLog.svelte';
import AdminInvites from '#lib/ui/AdminInvites.svelte';
import AdminOverview from '#lib/ui/AdminOverview.svelte';
import AdminRoleGrantHistory from '#lib/ui/AdminRoleGrantHistory.svelte';
import AdminSessions from '#lib/ui/AdminSessions.svelte';
import OpenSignupToggle from '#lib/ui/OpenSignupToggle.svelte';
import RoleGrantOfferForm from '#lib/ui/RoleGrantOfferForm.svelte';
import RoleGrantOfferHistory from '#lib/ui/RoleGrantOfferHistory.svelte';
import RoleGrantOfferInbox from '#lib/ui/RoleGrantOfferInbox.svelte';
import { account_sessions_rpc_context } from '#lib/ui/account_sessions_state.svelte.ts';
import { admin_accounts_rpc_context } from '#lib/ui/admin_accounts_state.svelte.ts';
import { admin_invites_rpc_context } from '#lib/ui/admin_invites_state.svelte.ts';
import { app_settings_rpc_context } from '#lib/ui/app_settings_state.svelte.ts';
import { audit_log_rpc_context } from '#lib/ui/audit_log_state.svelte.ts';
import { auth_state_context, type AuthState } from '#lib/ui/auth_state.svelte.ts';
import {
	RoleGrantOffersState,
	role_grant_offers_state_context,
	type RoleGrantOffersRpc
} from '#lib/ui/role_grant_offers_state.svelte.ts';
import { FUZ_APP_LABELS_EN } from '#lib/ui/fuz_app_labels.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import type { JsonrpcErrorCode } from '#lib/http/jsonrpc.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import {
	ERROR_ROLE_GRANT_OFFER_NOT_FOUND,
	ERROR_ROLE_GRANT_OFFER_SELF_TARGET
} from '#lib/auth/role_grant_offer_action_specs.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import ContextHarness from './ContextHarness.svelte';

// vitest resolves the server builds, which can't mount — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);
vi.mock('svelte/reactivity', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('./reactivity')
);

/** Resolve pending microtasks and macrotasks, then flush Svelte's effects. */
const settle = async (): Promise<void> => {
	await new Promise((resolve) => setTimeout(resolve, 0));
	flushSync();
};

let cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.reverse()) cleanup();
	cleanups = [];
});

/** Prose the server sent, which no component may show. */
const SERVER_PROSE = 'server prose in the server language';

/** The error a refusal of `code` with `reason` throws, its message the server's prose. */
const refusal = (reason: string, code: JsonrpcErrorCode): Error => {
	const e = rpc_error(reason, code);
	e.message = SERVER_PROSE;
	return e;
};

/** An RPC client whose every method but those in `methods` rejects with `error`. */
const failing_rpc = <T>(error: unknown, methods: Partial<T> = {}): T =>
	new Proxy(methods as Record<string, unknown>, {
		get: (target, key) => {
			if (typeof key !== 'string' || key === 'then') return undefined;
			if (key in target) return target[key];
			return async () => {
				throw error;
			};
		}
	}) as T;

const mount_with = async (
	component: Component<any>,
	setup: () => void,
	props: Record<string, unknown> = {}
): Promise<HTMLElement> => {
	const target = document.createElement('div');
	document.body.append(target);
	cleanups.push(() => target.remove());
	const instance = mount(ContextHarness, { target, props: { setup, component, props } });
	cleanups.push(() => void unmount(instance));
	await settle();
	return target;
};

/** Assert `target` shows `expected` and nothing it must never show. */
const assert_worded = (target: HTMLElement, expected: string): void => {
	const text = target.textContent;
	assert.include(text, expected);
	assert.notInclude(text, '[object Object]');
	assert.notInclude(text, SERVER_PROSE);
};

const FORBIDDEN = 'You are not allowed to do that.';
const forbidden = refusal('admin_required', JSONRPC_ERROR_CODES.forbidden);
const FORBIDDEN_WORDED = `${FORBIDDEN} (admin_required)`;

const auth_state = { account: null, logout: async () => {} } as unknown as AuthState;

const set_admin_rpcs = (error: unknown): void => {
	admin_accounts_rpc_context.set(() => failing_rpc(error));
	admin_invites_rpc_context.set(() => failing_rpc(error));
	audit_log_rpc_context.set(() => failing_rpc(error));
	app_settings_rpc_context.set(() => failing_rpc(error));
};

const create_offers_state = (rpc: Partial<RoleGrantOffersRpc>): RoleGrantOffersState =>
	new RoleGrantOffersState({
		rpc: failing_rpc<RoleGrantOffersRpc>(forbidden, rpc),
		account_id: () => null,
		actor_id: () => null
	});

describe('a failed list reads as worded text', () => {
	const admin_cases: Array<[name: string, component: Component<any>]> = [
		['AdminAccounts', AdminAccounts],
		['AdminSessions', AdminSessions],
		['AdminInvites', AdminInvites],
		['AdminAuditLog', AdminAuditLog],
		['AdminRoleGrantHistory', AdminRoleGrantHistory],
		['OpenSignupToggle', OpenSignupToggle]
	];
	test.each(admin_cases)('%s', async (_name, component) => {
		const target = await mount_with(component, () => set_admin_rpcs(forbidden));
		assert_worded(target, FORBIDDEN_WORDED);
	});

	test('AdminOverview, in every panel', async () => {
		const target = await mount_with(AdminOverview, () => {
			set_admin_rpcs(forbidden);
			auth_state_context.set(auth_state);
		});
		assert_worded(target, FORBIDDEN_WORDED);
		const shown = Array.from(target.querySelectorAll('p.color_c_50')).map((p) => p.textContent);
		assert.ok(shown.length >= 7, `every panel shows its failure, got ${shown.length}`);
		for (const text of shown) assert.strictEqual(text.trim(), FORBIDDEN_WORDED);
	});

	test('AccountSessions', async () => {
		const target = await mount_with(AccountSessions, () => {
			account_sessions_rpc_context.set(() =>
				failing_rpc(refusal('session_expired', JSONRPC_ERROR_CODES.unauthenticated))
			);
			auth_state_context.set(auth_state);
		});
		assert_worded(target, 'You need to log in. (session_expired)');
	});

	test('RoleGrantOfferInbox', async () => {
		const state = create_offers_state({});
		await state.fetch();
		const target = await mount_with(RoleGrantOfferInbox, () =>
			role_grant_offers_state_context.set(state)
		);
		assert_worded(target, FORBIDDEN_WORDED);
	});

	test('RoleGrantOfferHistory', async () => {
		const state = create_offers_state({});
		await state.fetch_history();
		const target = await mount_with(
			RoleGrantOfferHistory,
			() => role_grant_offers_state_context.set(state),
			{ current_actor_id: null }
		);
		assert_worded(target, FORBIDDEN_WORDED);
	});

	test('a connection failure reads as one', async () => {
		const target = await mount_with(AdminAccounts, () =>
			set_admin_rpcs(new TypeError('Failed to fetch'))
		);
		assert_worded(target, 'Connection failed');
	});

	test('a rate limit reads its wait', async () => {
		const limited = rpc_error('rate_limited', JSONRPC_ERROR_CODES.rate_limited);
		(limited as { data?: unknown }).data = { retry_after: 42 };
		const target = await mount_with(AdminInvites, () => set_admin_rpcs(limited));
		assert_worded(target, 'Too many attempts. Try again in 42 seconds.');
	});
});

describe('RoleGrantOfferForm', () => {
	const TO_ACCOUNT_ID = '44444444-4444-4444-8444-444444444444' as Uuid;

	const submit = async (error: unknown): Promise<HTMLElement> => {
		const state = create_offers_state({
			create: async () => {
				throw error;
			}
		});
		const target = await mount_with(
			RoleGrantOfferForm,
			() => role_grant_offers_state_context.set(state),
			{ to_account_id: TO_ACCOUNT_ID, roles: ['teacher'] }
		);
		const button = Array.from(target.querySelectorAll('button')).find(
			(b) => b.textContent?.trim() === 'send offer'
		);
		assert.ok(button);
		button.click();
		await settle();
		return target;
	};

	test('a reason the form names reads as its own label', async () => {
		const target = await submit(
			refusal(ERROR_ROLE_GRANT_OFFER_SELF_TARGET, JSONRPC_ERROR_CODES.forbidden)
		);
		assert_worded(target, FUZ_APP_LABELS_EN.role_grant_offer_self_target());
		assert.notInclude(target.textContent, `(${ERROR_ROLE_GRANT_OFFER_SELF_TARGET})`);
	});

	test('any other reason reads as its category and code', async () => {
		const target = await submit(
			refusal(ERROR_ROLE_GRANT_OFFER_NOT_FOUND, JSONRPC_ERROR_CODES.not_found)
		);
		assert_worded(target, `Not found. (${ERROR_ROLE_GRANT_OFFER_NOT_FOUND})`);
	});
});
