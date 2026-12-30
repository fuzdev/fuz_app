<!--
@component

The form that claims a new server's bootstrap token and creates its first keeper, who is also
an admin (`AuthState.bootstrap`). Show it while `AuthState.needs_bootstrap`.

It checks the fields before sending, and a submit that fails the check focuses the first
invalid one.

Needs `auth_state_context`.
-->
<script lang="ts">
	import { onMount } from 'svelte';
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
		redirect_on_bootstrap = resolve('/')
	}: {
		/**
		 * Where to go once the account is created, base path included. `null` stays at the current
		 * URL, for a form shown in place of the page it gates.
		 * @default the app's root
		 */
		redirect_on_bootstrap?: string | null;
	} = $props();

	const auth_state = auth_state_context.get();
	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const form_state = new FormState<'token' | 'username' | 'password' | 'password_confirm'>();

	let token = $state.raw('');
	let username = $state.raw('');
	let password = $state.raw('');
	let password_confirm = $state.raw('');

	const username_valid = $derived(is(Username, username));
	const passwords_match = $derived(password === password_confirm);
	const can_submit = $derived(
		token.trim() &&
			username.trim() &&
			username_valid &&
			password.length >= PASSWORD_LENGTH_MIN &&
			passwords_match
	);

	// the auth forms share the error, so one left by another form, or by an
	// earlier visit to this one, isn't about what this form holds
	onMount(() => auth_state.clear_verify_error());

	const handle_bootstrap = async (): Promise<void> => {
		// while verifying the fields are `readonly` and the `PendingButton` swallows
		// clicks, but Enter still submits the form and lands here
		if (auth_state.verifying) return;
		form_state.attempt();
		if (!can_submit) {
			if (!token.trim()) form_state.focus('token');
			else if (!username.trim() || !username_valid) form_state.focus('username');
			else if (password.length < PASSWORD_LENGTH_MIN) form_state.focus('password');
			else if (!passwords_match) form_state.focus('password_confirm');
			return;
		}
		const success = await auth_state.bootstrap(token.trim(), username.trim(), password);
		if (success) {
			form_state.reset();
			token = '';
			username = '';
			password = '';
			password_confirm = '';
			if (redirect_on_bootstrap !== null) await goto(redirect_on_bootstrap);
		}
	};
</script>

<form
	class="width_atmost_md"
	oninput={() => {
		auth_state.clear_verify_error();
	}}
	onsubmit={(e) => {
		e.preventDefault();
		void handle_bootstrap();
	}}
	{@attach form_state.form()}
>
	<label>
		<div class="title">{texts.bootstrap_token()}</div>
		<input
			name="token"
			type="password"
			bind:value={token}
			placeholder={texts.bootstrap_token_placeholder()}
			readonly={auth_state.verifying}
			{@attach autofocus()}
		/>
	</label>
	<label>
		<div class="title">{texts.username()}</div>
		<input
			name="username"
			type="text"
			bind:value={username}
			placeholder={texts.bootstrap_username_placeholder()}
			autocomplete="username"
			readonly={auth_state.verifying}
		/>
	</label>
	{#if form_state.show('username') && username && !username_valid}
		<p class="negative_60 font_size_sm mt_0 mb_xs">
			{texts.username_rule({ min: USERNAME_LENGTH_MIN, max: USERNAME_LENGTH_MAX })}
		</p>
	{/if}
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
			<p class="negative_60 font_size_sm mt_0 mb_xs">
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
			<p class="negative_60 font_size_sm mt_0 mb_xs">{texts.passwords_do_not_match()}</p>
		{/if}
	</fieldset>
	<div class="row gap_sm">
		<PendingButton
			pending={auth_state.verifying}
			onclick={handle_bootstrap}
			class={auth_state.verify_error ? 'palette_c' : ''}
		>
			{texts.create_account()}
		</PendingButton>
	</div>
	{#if auth_state.verify_error}
		<p role="alert" class="negative_60 font_size_sm mt_xs mb_0">
			{format_auth_error(auth_state.verify_error, texts)}
		</p>
	{/if}
</form>
