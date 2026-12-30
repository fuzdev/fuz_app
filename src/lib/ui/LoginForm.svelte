<!--
@component

A username and password login form (`AuthState.login`), which shows why a login failed. After a
password change it says to log in with the new one (`AuthState.password_changed`).

Needs `auth_state_context`.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import PendingButton from '@fuzdev/fuz_ui/PendingButton.svelte';
	import { autofocus } from '@fuzdev/fuz_ui/autofocus.svelte.ts';

	import { auth_state_context, format_auth_error } from './auth_state.svelte.ts';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';
	import { FormState } from './form_state.svelte.ts';

	const {
		username_label: username_label_prop,
		redirect_on_login = resolve('/')
	}: {
		/**
		 * Label and placeholder for the username field — set when the surface
		 * accepts only one of username/email so the UX matches.
		 * @default the texts' `username_or_email` (`fuz_app_texts_context`)
		 */
		username_label?: string;
		/**
		 * Where to go after a login, base path included. `null` stays at the current
		 * URL, for a form shown in place of the page it gates.
		 * @default the app's root
		 */
		redirect_on_login?: string | null;
	} = $props();

	const auth_state = auth_state_context.get();
	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const username_label = $derived(username_label_prop ?? texts.username_or_email());
	const form_state = new FormState<'username' | 'password'>();
	const id = $props.id();

	let username = $state.raw('');
	let password = $state.raw('');

	// the auth forms share the error, so one left by another form, or by an
	// earlier visit to this one, isn't about what this form holds
	onMount(() => auth_state.clear_verify_error());

	const handle_login = async (): Promise<void> => {
		// while verifying the fields are `readonly` and the `PendingButton` swallows
		// clicks, but Enter still submits the form and lands here
		if (auth_state.verifying) return;
		const u = username.trim();
		const p = password;
		if (!u) {
			form_state.focus('username');
			return;
		}
		if (!p) {
			form_state.focus('password');
			return;
		}
		const success = await auth_state.login(u, p);
		if (success) {
			form_state.reset();
			username = '';
			password = '';
			if (redirect_on_login !== null) await goto(redirect_on_login);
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
		void handle_login();
	}}
	{@attach form_state.form()}
>
	{#if auth_state.password_changed}
		<p id="{id}-password-changed">{texts.password_changed()}</p>
	{/if}
	<label>
		<div class="title">{username_label}</div>
		<input
			name="username"
			type="text"
			bind:value={username}
			placeholder={username_label}
			autocomplete="username"
			readonly={auth_state.verifying}
			aria-describedby={auth_state.password_changed ? `${id}-password-changed` : undefined}
			{@attach autofocus()}
		/>
	</label>
	<label>
		<div class="title">{texts.password()}</div>
		<input
			name="password"
			type="password"
			bind:value={password}
			placeholder={texts.password()}
			autocomplete="current-password"
			readonly={auth_state.verifying}
		/>
	</label>
	<div class="row gap_sm">
		<PendingButton
			pending={auth_state.verifying}
			onclick={handle_login}
			class={auth_state.verify_error ? 'palette_c' : ''}
		>
			{texts.log_in()}
		</PendingButton>
	</div>
	{#if auth_state.verify_error}
		<p role="alert" class="negative_60 font_size_sm mt_xs mb_0">
			{format_auth_error(auth_state.verify_error, texts)}
		</p>
	{/if}
</form>
