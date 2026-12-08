<script lang="ts">
	/**
	 * Account signup form — username + password (+ optional email).
	 *
	 * Calls `AuthState.signup` (`POST /api/account/signup`) via
	 * `auth_state_context`. Validates the `Username` schema and
	 * `PASSWORD_LENGTH_MIN` client-side; surfaces 403 (no invite),
	 * 409 (duplicate), and 429 (rate limited) inline. Submit focuses the
	 * first invalid field. Companion to `LoginForm` and `BootstrapForm`.
	 *
	 * @module
	 */

	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import PendingButton from '@fuzdev/fuz_ui/PendingButton.svelte';
	import { autofocus } from '@fuzdev/fuz_ui/autofocus.svelte.ts';
	import { is } from '@fuzdev/fuz_schema/schema.ts';

	import { USERNAME_LENGTH_MAX, USERNAME_LENGTH_MIN, Username } from '../primitive_schemas.ts';
	import { PASSWORD_LENGTH_MIN } from '../auth/password.ts';
	import { auth_state_context, format_auth_error } from './auth_state.svelte.ts';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';
	import { FormState } from './form_state.svelte.ts';

	const {
		redirect_on_signup = resolve('/')
	}: {
		/**
		 * Path to navigate to after a successful signup.
		 * @default '/'
		 */
		redirect_on_signup?: string;
	} = $props();

	const auth_state = auth_state_context.get();
	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const form_state = new FormState<'username' | 'email' | 'password' | 'password_confirm'>();

	let username = $state.raw('');
	let email = $state.raw('');
	let password = $state.raw('');
	let password_confirm = $state.raw('');

	const username_valid = $derived(is(Username, username));
	const passwords_match = $derived(password === password_confirm);
	const can_submit = $derived(
		username.trim() && username_valid && password.length >= PASSWORD_LENGTH_MIN && passwords_match
	);

	const handle_signup = async (): Promise<void> => {
		// while verifying the fields are `readonly` and the button `aria-disabled` —
		// `disabled` would drop focus to `<body>` — so Enter and clicks still land here
		if (auth_state.verifying) return;
		form_state.attempt();
		if (!can_submit) {
			if (!username.trim() || !username_valid) form_state.focus('username');
			else if (password.length < PASSWORD_LENGTH_MIN) form_state.focus('password');
			else if (!passwords_match) form_state.focus('password_confirm');
			return;
		}
		const success = await auth_state.signup(username.trim(), password, email.trim() || undefined);
		if (success) {
			form_state.reset();
			await goto(redirect_on_signup);
		}
	};
</script>

<form
	class="width_atmost_md"
	oninput={() => {
		auth_state.verify_error = null;
	}}
	onsubmit={(e) => {
		e.preventDefault();
		void handle_signup();
	}}
	{@attach form_state.form()}
>
	<label>
		<div class="title">{texts.username()}</div>
		<input
			name="username"
			type="text"
			bind:value={username}
			placeholder={texts.username()}
			autocomplete="username"
			readonly={auth_state.verifying}
			{@attach autofocus()}
		/>
	</label>
	{#if form_state.show('username') && username && !username_valid}
		<p class="color_c_50 font_size_sm mt_0 mb_xs">
			{texts.username_rule({ min: USERNAME_LENGTH_MIN, max: USERNAME_LENGTH_MAX })}
		</p>
	{/if}
	<label>
		<div class="title">{texts.email()}</div>
		<input
			name="email"
			type="email"
			bind:value={email}
			placeholder={texts.email_placeholder()}
			autocomplete="email"
			readonly={auth_state.verifying}
		/>
	</label>
	<fieldset>
		<label>
			<div class="title">{texts.new_password({ min: PASSWORD_LENGTH_MIN })}</div>
			<input
				name="password"
				type="password"
				bind:value={password}
				placeholder={texts.password()}
				autocomplete="new-password"
				readonly={auth_state.verifying}
			/>
		</label>
		{#if form_state.show('password') && password && password.length < PASSWORD_LENGTH_MIN}
			<p class="color_c_50 font_size_sm mt_0 mb_xs">
				{texts.password_too_short({ min: PASSWORD_LENGTH_MIN })}
			</p>
		{/if}
		<label>
			<div class="title">{texts.confirm_password()}</div>
			<input
				name="password_confirm"
				type="password"
				bind:value={password_confirm}
				placeholder={texts.confirm_password()}
				autocomplete="new-password"
				readonly={auth_state.verifying}
			/>
		</label>
		{#if form_state.show('password_confirm') && password && password_confirm && !passwords_match}
			<p class="color_c_50 font_size_sm mt_0 mb_xs">{texts.passwords_do_not_match()}</p>
		{/if}
	</fieldset>
	<div class="row gap_sm">
		<PendingButton
			pending={auth_state.verifying}
			disabled={false}
			aria-disabled={auth_state.verifying}
			onclick={handle_signup}
			class={auth_state.verify_error ? 'palette_c' : ''}
		>
			{texts.sign_up()}
		</PendingButton>
	</div>
	{#if auth_state.verify_error}
		<p class="color_c_50 font_size_sm mt_xs mb_0">
			{format_auth_error(auth_state.verify_error, texts)}
		</p>
	{/if}
</form>
