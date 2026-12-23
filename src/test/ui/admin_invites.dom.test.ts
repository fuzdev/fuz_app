// @vitest-environment jsdom

/**
 * Client-mount tests for `AdminInvites` — the create form submits from its
 * button and from Enter in a field, once each.
 *
 * jsdom has no implicit submission, so Enter is stood in for by what the HTML
 * spec has the browser do: click the form's default button, its first submit
 * button.
 *
 * @module
 */

import { describe, test, assert, vi } from 'vitest';

import AdminInvites from '#lib/ui/AdminInvites.svelte';
import {
	admin_invites_rpc_context,
	type AdminInvitesRpc
} from '#lib/ui/admin_invites_state.svelte.ts';
import {
	app_settings_rpc_context,
	type AppSettingsRpc
} from '#lib/ui/app_settings_state.svelte.ts';
import ContextHarness from './ContextHarness.svelte';
import { settle, use_dom_mounts } from './dom_test_helpers.ts';

// vitest resolves the server builds, which can't mount — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);
vi.mock('svelte/reactivity', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('./reactivity')
);

const { mount_settled } = use_dom_mounts();

const app_settings_rpc = {
	get: async () => ({
		settings: { open_signup: false, updated_at: null, updated_by: null, updated_by_username: null }
	})
} as unknown as AppSettingsRpc;

const mount_invites = async (
	create: () => Promise<unknown>,
	list: () => Promise<unknown> = async () => ({ items: [], next_cursor: null })
): Promise<{
	form: HTMLFormElement;
	email: HTMLInputElement;
	default_button: HTMLButtonElement;
}> => {
	const rpc = { list, create } as unknown as AdminInvitesRpc;
	const target = await mount_settled(ContextHarness, {
		setup: () => {
			admin_invites_rpc_context.set(() => rpc);
			app_settings_rpc_context.set(() => app_settings_rpc);
		},
		component: AdminInvites,
		props: {}
	});
	const form = target.querySelector('form');
	assert.ok(form);
	const email = form.querySelector<HTMLInputElement>('input[type="email"]');
	assert.ok(email);
	const default_button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
	assert.ok(default_button, 'without a submit button Enter does nothing');
	return { form, email, default_button };
};

const type_value = async (input: HTMLInputElement, value: string): Promise<void> => {
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
};

describe('AdminInvites create form', () => {
	test('the default button creates once, for an email the browser would refuse too', async () => {
		const create = vi.fn(async () => ({ ok: true }));
		const { email, default_button } = await mount_invites(create);
		assert.isTrue(default_button.disabled, 'nothing to invite yet');

		await type_value(email, 'not an email');
		default_button.click();
		await settle();

		assert.deepEqual(create.mock.calls, [[{ email: 'not an email', username: null }]]);
		assert.strictEqual(email.value, '');
	});

	test('while creating, the fields keep focus and a second submit creates nothing', async () => {
		const created = Promise.withResolvers<unknown>();
		const create = vi.fn(() => created.promise);
		const { form, email, default_button } = await mount_invites(create);
		await type_value(email, 'a@b.c');
		default_button.click();
		await settle();

		// disabling the focused field would drop its focus
		assert.isFalse(email.disabled);
		assert.isTrue(email.readOnly);

		form.requestSubmit();
		default_button.click();
		await settle();
		assert.strictEqual(create.mock.calls.length, 1);

		created.resolve({ ok: true });
		await settle();
		assert.isFalse(email.readOnly);
	});

	test('while the list reloads after a create, a second submit creates nothing', async () => {
		const empty_page = { items: [], next_cursor: null };
		const reloaded = Promise.withResolvers<unknown>();
		const list = vi
			.fn<() => Promise<unknown>>()
			.mockResolvedValueOnce(empty_page)
			.mockReturnValueOnce(reloaded.promise);
		const create = vi.fn(async () => ({ ok: true }));
		const { email, default_button } = await mount_invites(create, list);
		await type_value(email, 'a@b.c');
		default_button.click();
		await settle();
		assert.strictEqual(list.mock.calls.length, 2, 'the reload is in flight');

		default_button.click();
		await settle();
		assert.strictEqual(create.mock.calls.length, 1);
		assert.isTrue(email.readOnly);

		reloaded.resolve(empty_page);
		await settle();
		assert.strictEqual(email.value, '');
		assert.isFalse(email.readOnly);
	});
});
