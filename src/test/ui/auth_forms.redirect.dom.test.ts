// @vitest-environment jsdom

/**
 * Client-mount tests for where each auth form goes once the server signs the
 * browser in: the app's root by default, the path its `redirect_on_*` prop names,
 * or nowhere for `null`. A form that stays keeps nothing that was typed in it.
 *
 * @module
 */

import { test, assert, vi, beforeEach, afterEach, describe } from 'vitest';
import type { Component } from 'svelte';

import { AuthState, auth_state_context } from '#lib/ui/auth_state.svelte.ts';
import BootstrapForm from '#lib/ui/BootstrapForm.svelte';
import LoginForm from '#lib/ui/LoginForm.svelte';
import SignupForm from '#lib/ui/SignupForm.svelte';
import ContextHarness from './ContextHarness.svelte';
import { settle, use_dom_mounts } from './dom_test_helpers.ts';

// vitest resolves the server builds, which can't mount — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);

// there is no SvelteKit client to navigate, so record where the forms go
const goto_mock = vi.hoisted(() => vi.fn<(url: string) => Promise<void>>());
vi.mock('$app/navigation', () => ({ goto: goto_mock }));

beforeEach(() => {
	goto_mock.mockReset();
	// the sign-in's answer, then `check_session`'s
	const fetch_mock = vi.fn();
	fetch_mock.mockResolvedValueOnce(Response.json({ ok: true }));
	fetch_mock.mockResolvedValueOnce(
		Response.json({ account: { id: 'acct-1', username: 'alice' }, actor: null, role_grants: [] })
	);
	vi.stubGlobal('fetch', fetch_mock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

const { mount_settled } = use_dom_mounts();

const PASSWORD = 'a long enough password';

const forms: Array<
	[name: string, component: Component<any>, prop: string, fields: Record<string, string>]
> = [
	['LoginForm', LoginForm, 'redirect_on_login', { username: 'alice', password: PASSWORD }],
	[
		'SignupForm',
		SignupForm,
		'redirect_on_signup',
		{
			username: 'alice',
			email: 'alice@example.com',
			password: PASSWORD,
			password_confirm: PASSWORD
		}
	],
	[
		'BootstrapForm',
		BootstrapForm,
		'redirect_on_bootstrap',
		{ token: 'token', username: 'alice', password: PASSWORD, password_confirm: PASSWORD }
	]
];

describe.each(forms)('%s', (_name, component, prop, fields) => {
	/** Mount the form, fill it in, submit it, and answer it once the browser is signed in. */
	const submit_form = async (props: Record<string, unknown>): Promise<HTMLElement> => {
		const state = new AuthState();
		const target = await mount_settled(ContextHarness, {
			setup: () => auth_state_context.set(state),
			component,
			props
		});
		for (const [name, value] of Object.entries(fields)) {
			const input = target.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
			input.value = value;
			input.dispatchEvent(new Event('input', { bubbles: true }));
		}
		await settle();
		target
			.querySelector('form')!
			.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
		await vi.waitFor(() => assert.ok(state.verified && !state.verifying));
		await settle();
		return target;
	};

	/** Sign in through the form, and answer where it went. */
	const sign_in = async (props: Record<string, unknown>): Promise<Array<string>> => {
		await submit_form(props);
		return goto_mock.mock.calls.map(([url]) => url);
	};

	test('goes to the root by default', async () => {
		assert.deepEqual(await sign_in({}), ['/']);
	});

	test('goes to the path it is given', async () => {
		assert.deepEqual(await sign_in({ [prop]: '/admin?tab=audit' }), ['/admin?tab=audit']);
	});

	test('stays where it is when given null', async () => {
		assert.deepEqual(await sign_in({ [prop]: null }), []);
	});

	test('holds nothing it sent once it has signed in', async () => {
		const target = await submit_form({ [prop]: null });
		const held = Object.keys(fields).filter(
			(name) => target.querySelector<HTMLInputElement>(`input[name="${name}"]`)!.value !== ''
		);
		assert.deepEqual(held, []);
	});
});
