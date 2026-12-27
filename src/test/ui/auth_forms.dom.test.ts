// @vitest-environment jsdom

/**
 * Client-mount tests for the auth forms over one `AuthState`, as an app sets it
 * at its root: which failure of `AuthState.verify_error` a form shows. The forms
 * share the field, so a form that mounts clears what another left there, or what
 * it left itself on an earlier visit.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';
import type { Component } from 'svelte';

import { AuthState, auth_state_context, format_auth_error } from '#lib/ui/auth_state.svelte.ts';
import { FUZ_APP_TEXTS_EN } from '#lib/ui/fuz_app_texts.ts';
import BootstrapForm from '#lib/ui/BootstrapForm.svelte';
import LoginForm from '#lib/ui/LoginForm.svelte';
import SignupForm from '#lib/ui/SignupForm.svelte';
import AuthGateHarness from './AuthGateHarness.svelte';
import ContextHarness from './ContextHarness.svelte';
import { settle, use_dom_mounts } from './dom_test_helpers.ts';

// vitest resolves the server builds, which can't mount — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);

let fetch_mock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	fetch_mock = vi.fn();
	vi.stubGlobal('fetch', fetch_mock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

/** Answer the next request with a JSON body. */
const answer = (status: number, body: unknown): void => {
	fetch_mock.mockResolvedValueOnce(
		new Response(JSON.stringify(body), {
			status,
			headers: { 'Content-Type': 'application/json' }
		})
	);
};

const { mount_settled } = use_dom_mounts();

const mount_form = (state: AuthState, component: Component<any>): Promise<HTMLElement> =>
	mount_settled(ContextHarness, { setup: () => auth_state_context.set(state), component });

/** An `AuthState` a refused login left with its error. */
const refused_login = async (): Promise<{ state: AuthState; words: string }> => {
	const state = new AuthState();
	answer(401, { error: 'invalid_credentials' });
	await state.login('alice', 'wrong password');
	assert.deepEqual(state.verify_error, { kind: 'invalid_credentials' });
	return { state, words: format_auth_error(state.verify_error!, FUZ_APP_TEXTS_EN) };
};

describe('a form that mounts shows no earlier failure', () => {
	const forms: Array<[name: string, component: Component<any>]> = [
		['LoginForm', LoginForm],
		['SignupForm', SignupForm],
		['BootstrapForm', BootstrapForm]
	];
	test.each(forms)('%s', async (_name, component) => {
		const { state, words } = await refused_login();
		const target = await mount_form(state, component);
		assert.ok(target.querySelector('form'), 'the form renders');
		assert.notInclude(target.textContent, words);
		assert.isNull(target.querySelector('.palette_c'), 'no error color on the button');
		assert.isNull(state.verify_error);
	});
});

test('a mounted form shows its own failure', async () => {
	const state = new AuthState();
	const target = await mount_form(state, LoginForm);
	answer(401, { error: 'invalid_credentials' });
	await state.login('alice', 'wrong password');
	await settle();
	assert.include(
		target.textContent,
		format_auth_error({ kind: 'invalid_credentials' }, FUZ_APP_TEXTS_EN)
	);
});

test('a bootstrap refused for a closed window moves the gate to the login form, which says why', async () => {
	const state = new AuthState();
	answer(401, { error: 'authentication_required', bootstrap_available: true });
	await state.check_session();
	const target = await mount_settled(AuthGateHarness, { auth_state: state });
	assert.ok(target.querySelector('input[name="token"]'), 'the gate offers the bootstrap form');

	answer(403, { error: 'already_bootstrapped' });
	answer(401, { error: 'authentication_required' });
	await state.bootstrap('token', 'admin', 'password');
	await settle();

	assert.isNull(target.querySelector('input[name="token"]'), 'the bootstrap form is gone');
	assert.ok(target.querySelector('input[autocomplete="current-password"]'), 'the login form shows');
	assert.include(target.textContent, FUZ_APP_TEXTS_EN.already_bootstrapped());
});
