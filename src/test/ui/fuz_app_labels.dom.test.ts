// @vitest-environment jsdom

/**
 * The labels context reaches the components that read it — their own text
 * and the failures they word — and a switch of the locale its getter reads
 * swaps their labels in place.
 *
 * @module
 */

import { describe, test, assert, vi } from 'vitest';
import { flushSync, type Component } from 'svelte';

import {
	FUZ_APP_LABELS_EN,
	fuz_app_labels_context,
	type FuzAppLabels
} from '#lib/ui/fuz_app_labels.ts';
import {
	app_settings_rpc_context,
	type AppSettingsRpc
} from '#lib/ui/app_settings_state.svelte.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { auth_state_context, type AuthState } from '#lib/ui/auth_state.svelte.ts';
import type { AppSurface } from '#lib/http/surface.ts';
import AdminSettings from '#lib/ui/AdminSettings.svelte';
import AdminSessions from '#lib/ui/AdminSessions.svelte';
import AdminOverview from '#lib/ui/AdminOverview.svelte';
import AdminInvites from '#lib/ui/AdminInvites.svelte';
import {
	admin_accounts_rpc_context,
	type AdminAccountsRpc
} from '#lib/ui/admin_accounts_state.svelte.ts';
import {
	admin_invites_rpc_context,
	type AdminInvitesRpc
} from '#lib/ui/admin_invites_state.svelte.ts';
import { audit_log_rpc_context, type AuditLogRpc } from '#lib/ui/audit_log_state.svelte.ts';
import AdminSurface from '#lib/ui/AdminSurface.svelte';
import LabelsHarness from './LabelsHarness.svelte';
import ContextHarness from './ContextHarness.svelte';
import { settle, use_dom_mounts } from './dom_test_helpers.ts';

// vitest resolves the server builds, which can't mount — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);

/** Labels that name their key and values, so a test sees which label rendered. */
const LABELS_XX = Object.fromEntries(
	Object.keys(FUZ_APP_LABELS_EN).map((key) => [
		key,
		(params?: Record<string, unknown>) =>
			params ? `xx:${key}:${Object.values(params).join(',')}` : `xx:${key}`
	])
) as unknown as FuzAppLabels;

const { mount_settled, on_cleanup } = use_dom_mounts();

const failing_app_settings_rpc: AppSettingsRpc = {
	get: async () => {
		throw rpc_error('admin_required', JSONRPC_ERROR_CODES.forbidden);
	},
	update: async () => {
		throw rpc_error('admin_required', JSONRPC_ERROR_CODES.forbidden);
	}
};

const mount_harness = async (): Promise<HTMLElement> => {
	const app_settings_rpc = failing_app_settings_rpc;
	return mount_settled(LabelsHarness, {
		labels_by_locale: { en: FUZ_APP_LABELS_EN, xx: LABELS_XX },
		app_settings_rpc
	});
};

const switch_locale = (target: HTMLElement): void => {
	const button = target.querySelector('.switch-locale');
	assert(button instanceof HTMLButtonElement);
	button.click();
	flushSync();
};

describe('fuz_app_labels_context', () => {
	test("Datatable's empty state and a worded failure read the context, and swap in place", async () => {
		const target = await mount_harness();
		const empty = target.querySelector('.datatable-empty');
		assert.ok(empty);
		assert.strictEqual(empty.textContent.trim(), 'no data');
		assert.include(target.textContent, 'You are not allowed to do that. (admin_required)');

		switch_locale(target);
		assert.strictEqual(empty.textContent.trim(), 'xx:no_data');
		assert.include(target.textContent, 'xx:error_with_code:xx:request_forbidden,admin_required');
		assert.notInclude(target.textContent, 'You are not allowed');

		switch_locale(target);
		assert.strictEqual(empty.textContent.trim(), 'no data');
	});
});

/** Mount `component` under `labels`, with whatever else `setup` sets. */
const mount_with_labels = async (
	component: Component<any>,
	labels: FuzAppLabels,
	setup: () => void = () => {}
): Promise<HTMLElement> => {
	return mount_settled(ContextHarness, {
		setup: () => {
			fuz_app_labels_context.set(() => labels);
			setup();
		},
		component
	});
};

const set_admin_settings_contexts = (): void => {
	auth_state_context.set({
		account: { username: 'ada' },
		logout: async () => {}
	} as unknown as AuthState);
	app_settings_rpc_context.set(() => failing_app_settings_rpc);
};

describe('admin components', () => {
	test("AdminSettings' headings and account line read the labels, the username kept bold", async () => {
		const en = await mount_with_labels(
			AdminSettings,
			FUZ_APP_LABELS_EN,
			set_admin_settings_contexts
		);
		assert.strictEqual(en.querySelector('h1')?.textContent, 'Settings');
		const en_line = en.querySelector('section > p');
		assert.ok(en_line);
		assert.strictEqual(en_line.textContent.trim(), 'Logged in as ada.');
		assert.strictEqual(en_line.querySelector('strong')?.textContent, 'ada');

		const xx = await mount_with_labels(AdminSettings, LABELS_XX, set_admin_settings_contexts);
		assert.strictEqual(xx.querySelector('h1')?.textContent, 'xx:admin_settings');
		assert.deepEqual(
			Array.from(xx.querySelectorAll('h2')).map((h) => h.textContent),
			['xx:admin_signup', 'xx:admin_authentication']
		);
		const xx_line = xx.querySelector('section > p');
		assert.ok(xx_line);
		assert.strictEqual(xx_line.textContent.trim(), 'xx:admin_logged_in_as_account:ada');
		assert.strictEqual(xx_line.querySelector('strong')?.textContent, 'ada');
	});

	test("AdminSurface words its load failure, and SurfaceExplorer's chrome reads the labels", async () => {
		const surface: AppSurface = {
			middleware: [],
			routes: [
				{
					method: 'GET',
					path: '/x',
					auth: { account: 'none', actor: 'none' },
					applicable_middleware: [],
					description: 'a route',
					is_mutation: false,
					transaction: false,
					raw_body: false,
					rate_limit_key: null,
					params_schema: null,
					query_schema: null,
					input_schema: null,
					output_schema: {},
					error_schemas: null
				}
			],
			rpc_endpoints: [],
			ws_endpoints: [],
			env: [],
			events: [],
			diagnostics: []
		};
		const responses = [
			new Response(JSON.stringify({ error: 'admin_required', message: 'server prose' }), {
				status: 403
			}),
			new Response(JSON.stringify(surface), { status: 200 })
		];
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => responses.shift())
		);
		on_cleanup(() => vi.unstubAllGlobals());

		const target = await mount_with_labels(AdminSurface, LABELS_XX);
		assert.strictEqual(target.querySelector('h1')?.textContent, 'xx:admin_surface');
		assert.include(target.textContent, 'xx:error_with_code:xx:request_forbidden,admin_required');
		assert.notInclude(target.textContent, 'server prose');
		const retry = target.querySelector('button');
		assert(retry instanceof HTMLButtonElement);
		assert.strictEqual(retry.textContent, 'xx:admin_retry');

		retry.click();
		await settle();
		await settle();
		assert.strictEqual(target.querySelector('h3')?.textContent, 'xx:admin_surface_routes');
		assert.include(
			Array.from(target.querySelectorAll('.chip')).map((c) => c.textContent.trim()),
			'xx:admin_surface_route_count:1'
		);
		assert.strictEqual(target.querySelector('th')?.textContent, 'xx:admin_surface_method');
		// the filter's `all` is chrome; the other options are auth kinds, shown as they are
		assert.deepEqual(
			Array.from(target.querySelectorAll('select option')).map((o) => o.textContent),
			['xx:admin_surface_auth_all', 'none', 'authenticated', 'role', 'credential', 'keeper']
		);
		assert.strictEqual(
			target.querySelector('button[aria-expanded]')?.getAttribute('aria-label'),
			'xx:admin_surface_route_details:GET /x'
		);
	});
});

const CREATED_AT = '2026-01-01T00:00:00.000Z';
const EXPIRES_AT = '2026-02-01T00:00:00.000Z';

const admin_accounts_rpc = {
	list_accounts: async () => ({
		accounts: [
			{
				account: {
					id: 'a1',
					username: 'ada',
					email: null,
					email_verified: false,
					created_at: CREATED_AT,
					updated_at: CREATED_AT,
					deleted_at: null
				},
				actor: null,
				role_grants: [],
				pending_offers: []
			}
		],
		grantable_roles: []
	}),
	list_sessions: async () => ({
		items: [
			{
				id: 's1',
				account_id: 'a1',
				username: 'ada',
				created_at: CREATED_AT,
				expires_at: EXPIRES_AT
			}
		],
		next_cursor: null
	})
} as unknown as AdminAccountsRpc;

const admin_invites_rpc = {
	list: async () => ({
		items: [
			{
				id: 'i1',
				email: 'b@example.com',
				username: null,
				claimed_at: null,
				claimed_by: null,
				claimed_by_username: null,
				created_at: CREATED_AT,
				created_by: null,
				created_by_username: null
			}
		],
		next_cursor: null
	})
} as unknown as AdminInvitesRpc;

const audit_log_rpc: AuditLogRpc = {
	list: async () => ({ events: [] }),
	role_grant_history: async () => ({ events: [] })
};

const set_admin_rpcs = (): void => {
	auth_state_context.set({ account: null, logout: async () => {} } as unknown as AuthState);
	admin_accounts_rpc_context.set(() => admin_accounts_rpc);
	admin_invites_rpc_context.set(() => admin_invites_rpc);
	audit_log_rpc_context.set(() => audit_log_rpc);
	app_settings_rpc_context.set(() => failing_app_settings_rpc);
};

const to_headers = (target: HTMLElement): Array<string> =>
	Array.from(target.querySelectorAll('.datatable-header-cell')).map((c) => c.textContent.trim());

const to_chips = (target: HTMLElement): Array<string> =>
	Array.from(target.querySelectorAll('.chip')).map((c) => c.textContent.trim());

describe('admin components with data', () => {
	test("AdminSessions' heading, count, column headers, and times read the labels", async () => {
		const en = await mount_with_labels(AdminSessions, FUZ_APP_LABELS_EN, set_admin_rpcs);
		assert.strictEqual(en.querySelector('h1')?.textContent, 'Active Sessions');
		assert.include(to_chips(en), '1 active');
		assert.deepEqual(to_headers(en), ['user', 'session', 'created', 'expires', '']);

		const xx = await mount_with_labels(AdminSessions, LABELS_XX, set_admin_rpcs);
		assert.strictEqual(xx.querySelector('h1')?.textContent, 'xx:admin_active_sessions');
		assert.include(to_chips(xx), 'xx:active_session_count:1');
		assert.deepEqual(to_headers(xx), [
			'xx:admin_user',
			'xx:session',
			'xx:session_created',
			'xx:session_expires',
			''
		]);
		assert.include(xx.textContent, `xx:relative_time:${CREATED_AT}`);
		assert.include(xx.textContent, 'xx:admin_revoke_sessions');
	});

	test("AdminOverview's panel headings and count words read the labels", async () => {
		const en = await mount_with_labels(AdminOverview, FUZ_APP_LABELS_EN, set_admin_rpcs);
		const en_headings = Array.from(en.querySelectorAll('h3')).map((h) => h.textContent);
		assert.deepEqual(en_headings, [
			'Accounts',
			'Sessions',
			'Invites',
			'Recent Activity',
			'Security',
			'System'
		]);
		assert.include(en.textContent, '1 unroled');
		assert.include(en.textContent, 'no events');
		// a count of one reads singular beside its number
		assert.include(
			Array.from(en.querySelectorAll('.baseline-row span')).map((el) => el.textContent.trim()),
			'account'
		);

		const xx = await mount_with_labels(AdminOverview, LABELS_XX, set_admin_rpcs);
		const xx_headings = Array.from(xx.querySelectorAll('h3')).map((h) => h.textContent);
		assert.deepEqual(xx_headings, [
			'xx:admin_accounts',
			'xx:sessions',
			'xx:admin_invites',
			'xx:admin_recent_activity',
			'xx:admin_security',
			'xx:admin_system'
		]);
		const words = Array.from(xx.querySelectorAll('.baseline-row span')).map((el) =>
			el.textContent.trim()
		);
		assert.include(words, 'xx:admin_overview_accounts:1');
		assert.include(words, 'xx:admin_overview_unroled:1');
		assert.include(words, 'xx:admin_overview_active:1');
		assert.include(words, 'xx:admin_overview_unclaimed:1');
		assert.include(xx.textContent, 'xx:admin_no_events');
		assert.include(xx.textContent, 'xx:admin_failed_logins_in_window:0,24');
		assert.include(xx.textContent, 'xx:admin_newest_session:');
	});

	test("AdminOverview's sentence labels read whole, their spacing kept and the names bold", async () => {
		const UPDATED_AT = CREATED_AT;
		const en = await mount_with_labels(AdminOverview, FUZ_APP_LABELS_EN, () => {
			set_admin_rpcs();
			auth_state_context.set({
				account: { username: 'ada' },
				logout: async () => {}
			} as unknown as AuthState);
			app_settings_rpc_context.set(() => ({
				get: async () => ({
					settings: {
						open_signup: false,
						updated_at: UPDATED_AT,
						updated_by: null,
						updated_by_username: 'bob'
					}
				}),
				update: async () => {
					throw new Error('unused');
				}
			}));
		});
		const sentences = Array.from(en.querySelectorAll('section p')).map((p) => ({
			text: p.textContent.replace(/\s+/g, ' ').trim(),
			bold: p.querySelector('strong')?.textContent ?? null
		}));
		const time = (timestamp: string): string => FUZ_APP_LABELS_EN.relative_time({ timestamp });
		assert.deepInclude(sentences, {
			text: `newest session: ada ${time(CREATED_AT)}`,
			bold: 'ada'
		});
		assert.deepInclude(sentences, {
			text: `last changed: ${time(UPDATED_AT)} by bob`,
			bold: 'bob'
		});
		assert.deepInclude(sentences, { text: 'Logged in as ada.', bold: 'ada' });
	});

	test('a count while more pages exist reads as at least the loaded', async () => {
		const set_paged_rpcs = (): void => {
			set_admin_rpcs();
			admin_accounts_rpc_context.set(() => ({
				...admin_accounts_rpc,
				list_sessions: async () => ({
					...(await admin_accounts_rpc.list_sessions({} as any)),
					next_cursor: 'more'
				})
			}));
			admin_invites_rpc_context.set(() => ({
				...admin_invites_rpc,
				list: async () => ({ ...(await admin_invites_rpc.list({} as any)), next_cursor: 'more' })
			}));
		};
		const sessions = await mount_with_labels(AdminSessions, FUZ_APP_LABELS_EN, set_paged_rpcs);
		assert.include(to_chips(sessions), '1+ active');
		const invites = await mount_with_labels(AdminInvites, FUZ_APP_LABELS_EN, set_paged_rpcs);
		assert.include(to_chips(invites), '1+ unclaimed / 1+ total');
	});

	test("AdminInvites' counts, fields, columns, and chips read the labels", async () => {
		const en = await mount_with_labels(AdminInvites, FUZ_APP_LABELS_EN, set_admin_rpcs);
		assert.include(to_chips(en), '1 unclaimed / 1 total');
		assert.strictEqual(
			en.querySelector('input[type="email"]')?.getAttribute('placeholder'),
			'email (optional)'
		);

		const xx = await mount_with_labels(AdminInvites, LABELS_XX, set_admin_rpcs);
		assert.strictEqual(xx.querySelector('h1')?.textContent, 'xx:admin_invites');
		assert.include(to_chips(xx), 'xx:admin_invite_counts:1,1');
		assert.include(to_chips(xx), 'xx:admin_invite_unclaimed');
		assert.strictEqual(
			xx.querySelector('input[type="email"]')?.getAttribute('placeholder'),
			'xx:admin_invite_email_placeholder'
		);
		assert.deepEqual(to_headers(xx), [
			'xx:admin_invite_email',
			'xx:username',
			'xx:admin_invite_status',
			'xx:admin_created',
			'xx:admin_created_by',
			'xx:admin_actions'
		]);
	});
});
