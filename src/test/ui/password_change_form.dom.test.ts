// @vitest-environment jsdom

/**
 * Client-mount tests for `PasswordChangeForm`: what it checks before sending, what it shows for
 * each refusal and what it leaves in the fields, and where the person lands after a change, which
 * signs the tab out.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';

import { PASSWORD_LENGTH_MAX, PASSWORD_LENGTH_MIN } from '#lib/auth/password.ts';
import { AuthState, auth_state_context } from '#lib/ui/auth_state.svelte.ts';
import {
	FUZ_APP_TEXTS_EN,
	fuz_app_texts_context,
	type FuzAppTexts
} from '#lib/ui/fuz_app_texts.ts';
import PasswordChangeForm from '#lib/ui/PasswordChangeForm.svelte';
import ContextHarness from './ContextHarness.svelte';
import PasswordGateHarness from './PasswordGateHarness.svelte';
import { settle, use_dom_mounts } from './dom_test_helpers.ts';

// there is no SvelteKit client to navigate, so record where the form goes
const goto_mock = vi.hoisted(() => vi.fn<(url: string) => Promise<void>>());
vi.mock('$app/navigation', () => ({ goto: goto_mock }));

const FIELDS = ['current_password', 'new_password', 'password_confirm'] as const;
type Field = (typeof FIELDS)[number];

const OLD = 'the old password';
const NEW = 'the new password';
const FILLED: Record<Field, string> = {
	current_password: OLD,
	new_password: NEW,
	password_confirm: NEW
};

const ACCOUNT = { id: 'acct-1', username: 'alice' };

let fetch_mock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	goto_mock.mockReset();
	fetch_mock = vi.fn();
	vi.stubGlobal('fetch', fetch_mock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

const { mount_settled } = use_dom_mounts();

/** Answer the next request with a JSON body. */
const answer = (body: unknown, status = 200): void => {
	fetch_mock.mockResolvedValueOnce(Response.json(body, { status }));
};

const signed_in = async (): Promise<AuthState> => {
	const state = new AuthState();
	answer({ account: ACCOUNT, actor: null, role_grants: [] });
	await state.check_session();
	fetch_mock.mockClear();
	return state;
};

const mount_form = async (
	state: AuthState,
	props: Record<string, unknown> = {},
	texts: FuzAppTexts = FUZ_APP_TEXTS_EN
): Promise<HTMLElement> =>
	mount_settled(ContextHarness, {
		setup: () => {
			auth_state_context.set(state);
			fuz_app_texts_context.set(() => texts);
		},
		component: PasswordChangeForm,
		props
	});

const field = (target: HTMLElement, name: string): HTMLInputElement => {
	const input = target.querySelector(`input[name="${name}"]`);
	assert(input instanceof HTMLInputElement);
	return input;
};

const fill = (target: HTMLElement, values: Record<Field, string>): void => {
	for (const name of FIELDS) {
		const input = field(target, name);
		input.value = values[name];
		input.dispatchEvent(new Event('input', { bubbles: true }));
	}
};

const submit = async (target: HTMLElement, state: AuthState): Promise<void> => {
	target
		.querySelector('form')!
		.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
	await vi.waitFor(() => assert.ok(!state.verifying));
	await settle();
};

/** The fields that still hold something. */
const held = (target: HTMLElement): Array<string> =>
	FIELDS.filter((name) => field(target, name).value !== '');

test('names its fields for a password manager, and the account they belong to', async () => {
	const target = await mount_form(await signed_in());
	const inputs = Array.from(target.querySelectorAll('input'));
	assert.deepEqual(
		inputs.map((i) => [i.name, i.type, i.getAttribute('autocomplete')]),
		[
			['username', 'text', 'username'],
			['current_password', 'password', 'current-password'],
			['new_password', 'password', 'new-password'],
			['password_confirm', 'password', 'new-password']
		]
	);
	assert.strictEqual(inputs[0]!.value, 'alice');
	assert.ok(inputs[0]!.hidden);
});

test('says what a change does before it is sent', async () => {
	const target = await mount_form(await signed_in());
	assert.include(target.textContent, FUZ_APP_TEXTS_EN.password_change_note());
});

describe('a submit that fails the check sends nothing and focuses the field', () => {
	const cases: Array<
		[label: string, values: Partial<typeof FILLED>, focused: Field, text: string]
	> = [
		['no current password', { current_password: '' }, 'current_password', ''],
		[
			'a short new password',
			{ new_password: 'short', password_confirm: 'short' },
			'new_password',
			`password must be at least ${PASSWORD_LENGTH_MIN} characters`
		],
		[
			'a new password one past the limit',
			{
				new_password: 'x'.repeat(PASSWORD_LENGTH_MAX + 1),
				password_confirm: 'x'.repeat(PASSWORD_LENGTH_MAX + 1)
			},
			'new_password',
			`password must be at most ${PASSWORD_LENGTH_MAX} characters`
		],
		[
			'two new passwords that differ',
			{ password_confirm: `${NEW}!` },
			'password_confirm',
			'passwords do not match'
		]
	];
	test.each(cases)('%s', async (_label, values, focused, text) => {
		const state = await signed_in();
		const target = await mount_form(state);
		fill(target, { ...FILLED, ...values });
		await submit(target, state);
		assert.strictEqual(fetch_mock.mock.calls.length, 0);
		assert.strictEqual(document.activeElement, field(target, focused));
		assert.include(target.textContent, text);
	});
});

test.each([PASSWORD_LENGTH_MIN, PASSWORD_LENGTH_MAX])(
	'a new password of %s characters is sent',
	async (length) => {
		const state = await signed_in();
		const target = await mount_form(state);
		const new_password = 'x'.repeat(length);
		fill(target, { ...FILLED, new_password, password_confirm: new_password });
		answer({ ok: true });
		await submit(target, state);
		const init = fetch_mock.mock.calls[0]![1] as RequestInit;
		assert.deepEqual(JSON.parse(init.body as string), { current_password: OLD, new_password });
	}
);

describe('a refusal', () => {
	test('a wrong current password says so, and empties and focuses that field alone', async () => {
		const state = await signed_in();
		const target = await mount_form(state);
		fill(target, FILLED);
		answer({ error: 'invalid_credentials' }, 401);
		answer({ account: ACCOUNT, actor: null, role_grants: [] });
		await submit(target, state);
		assert.include(target.textContent, "That isn't your current password.");
		assert.notInclude(target.textContent, FUZ_APP_TEXTS_EN.invalid_credentials());
		assert.deepEqual(held(target), ['new_password', 'password_confirm']);
		assert.strictEqual(document.activeElement, field(target, 'current_password'));
		assert.deepEqual(goto_mock.mock.calls, []);

		const input = field(target, 'current_password');
		input.value = 'x';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await settle();
		assert.notInclude(target.textContent, "That isn't your current password.");
	});

	test('any other failure says why and keeps the fields, to send again', async () => {
		const state = await signed_in();
		const target = await mount_form(state);
		fill(target, FILLED);
		answer({ error: 'rate_limit_exceeded', retry_after: 120 }, 429);
		await submit(target, state);
		assert.include(target.textContent, 'Too many attempts. Try again in 2 minutes.');
		assert.deepEqual(held(target), [...FIELDS]);
		fetch_mock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
		await submit(target, state);
		assert.include(target.textContent, FUZ_APP_TEXTS_EN.connection_error());
		assert.deepEqual(held(target), [...FIELDS]);
	});
});

describe('after a change', () => {
	const change = async (props: Record<string, unknown>): Promise<HTMLElement> => {
		const state = await signed_in();
		const target = await mount_form(state, props);
		fill(target, FILLED);
		answer({ ok: true, sessions_revoked: 1, tokens_revoked: 0 });
		await submit(target, state);
		assert.strictEqual(state.verified, false);
		return target;
	};

	test('with no gate it stays, holds nothing, and says it is done', async () => {
		const target = await change({});
		assert.deepEqual(goto_mock.mock.calls, []);
		assert.deepEqual(held(target), []);
		assert.include(target.textContent, 'Your password is changed. Log in with the new one.');
	});

	test('goes to the path it is given', async () => {
		await change({ redirect_on_password_change: '/login' });
		assert.deepEqual(
			goto_mock.mock.calls.map(([url]) => url),
			['/login']
		);
	});
});

describe('behind a session gate', () => {
	const NOTICE = 'Your password is changed. Log in with the new one.';

	const gated = async (): Promise<{ state: AuthState; target: HTMLElement }> => {
		const state = await signed_in();
		const target = await mount_settled(PasswordGateHarness, { auth_state: state });
		fill(target, FILLED);
		return { state, target };
	};

	test('a change moves to the login form, which says why until a login', async () => {
		const { state, target } = await gated();
		answer({ ok: true });
		await submit(target, state);
		assert.isNull(target.querySelector('input[name="new_password"]'), 'the password form is gone');
		assert.include(target.textContent, NOTICE);
		// the login form takes focus, so a screen reader hears the notice with the field
		const described_by = field(target, 'username').getAttribute('aria-describedby');
		assert.ok(described_by);
		assert.strictEqual(document.getElementById(described_by)?.textContent, NOTICE);

		answer({ ok: true });
		answer({ account: ACCOUNT, actor: null, role_grants: [] });
		await state.login('alice', NEW);
		await settle();
		assert.notInclude(target.textContent, NOTICE);
	});

	test('a session that ended moves to the login form, which says to log in', async () => {
		const { state, target } = await gated();
		answer({ error: 'invalid_credentials' }, 401);
		answer({ error: 'authentication_required' }, 401);
		await submit(target, state);
		assert.isNull(target.querySelector('input[name="new_password"]'), 'the password form is gone');
		assert.include(target.textContent, FUZ_APP_TEXTS_EN.request_unauthenticated());
		assert.notInclude(target.textContent, "That isn't your current password.");
		assert.notInclude(target.textContent, NOTICE);
	});
});

test('reads its texts from the context', async () => {
	const texts: FuzAppTexts = {
		...FUZ_APP_TEXTS_EN,
		current_password: () => 'contraseña actual',
		change_password: () => 'cambiar contraseña',
		invalid_current_password: () => 'Esa no es tu contraseña actual.'
	};
	const state = await signed_in();
	const target = await mount_form(state, {}, texts);
	assert.include(target.textContent, 'contraseña actual');
	assert.strictEqual(target.querySelector('button')?.textContent.trim(), 'cambiar contraseña');
	fill(target, FILLED);
	answer({ error: 'invalid_credentials' }, 401);
	answer({ account: ACCOUNT, actor: null, role_grants: [] });
	await submit(target, state);
	assert.include(target.textContent, 'Esa no es tu contraseña actual.');
});
