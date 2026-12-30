<!--
@component

A form to change the signed-in account's own password (`AuthState.change_password`): the current
one, and the new one twice. It shows why a change failed, such as a wrong current password.

A change ends every session of the account, this browser's included, so the tab is signed out.
A gate on `AuthState.verified` then shows its login form in this form's place, and `LoginForm`
says that the password changed. It ends the account's API tokens too, which the form doesn't
say: an app whose users make them says so beside it.

It checks the new password before sending, and a submit that fails the check focuses the first
invalid field. A wrong current password empties that field alone, and any other failure none.

Needs `auth_state_context`.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import PendingButton from '@fuzdev/fuz_ui/PendingButton.svelte';

	import { PASSWORD_LENGTH_MAX, PASSWORD_LENGTH_MIN } from '../auth/password.ts';
	import { auth_state_context, format_auth_error } from './auth_state.svelte.ts';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';
	import { FormState } from './form_state.svelte.ts';

	const {
		redirect_on_password_change = null
	}: {
		/**
		 * Where to go after a change, base path included, such as the app's login page. `null`
		 * stays at the current URL, for a form behind a gate that shows a login form in its place.
		 * @default null
		 */
		redirect_on_password_change?: string | null;
	} = $props();

	const auth_state = auth_state_context.get();
	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const form_state = new FormState<'current_password' | 'new_password' | 'password_confirm'>();

	let current_password = $state.raw('');
	let new_password = $state.raw('');
	let password_confirm = $state.raw('');

	const too_short = $derived(new_password.length < PASSWORD_LENGTH_MIN);
	const too_long = $derived(new_password.length > PASSWORD_LENGTH_MAX);
	const passwords_match = $derived(new_password === password_confirm);

	// the auth forms share the error, so one left by another form, or by an
	// earlier visit to this one, isn't about what this form holds
	onMount(() => auth_state.clear_verify_error());

	const handle_password_change = async (): Promise<void> => {
		// while verifying the fields are `readonly` and the `PendingButton` swallows
		// clicks, but Enter still submits the form and lands here
		if (auth_state.verifying) return;
		form_state.attempt();
		if (!current_password) {
			form_state.focus('current_password');
			return;
		}
		if (too_short || too_long) {
			form_state.focus('new_password');
			return;
		}
		if (!passwords_match) {
			form_state.focus('password_confirm');
			return;
		}
		const success = await auth_state.change_password(current_password, new_password);
		if (success) {
			form_state.reset();
			current_password = '';
			new_password = '';
			password_confirm = '';
			if (redirect_on_password_change !== null) await goto(redirect_on_password_change);
		} else if (auth_state.verify_error?.kind === 'invalid_current_password') {
			current_password = '';
			form_state.focus('current_password');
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
		void handle_password_change();
	}}
	{@attach form_state.form()}
>
	{#if auth_state.password_changed}
		<p>{texts.password_changed()}</p>
	{:else}
		<p>{texts.password_change_note()}</p>
	{/if}
	<!-- not for the reader: it tells a password manager whose password this is -->
	<input
		name="username"
		type="text"
		value={auth_state.account?.username ?? ''}
		autocomplete="username"
		readonly
		hidden
	/>
	<label>
		<div class="title">{texts.current_password()}</div>
		<input
			name="current_password"
			type="password"
			bind:value={current_password}
			placeholder={texts.current_password()}
			autocomplete="current-password"
			readonly={auth_state.verifying}
		/>
	</label>
	<fieldset>
		<label>
			<div class="title">{texts.replacement_password({ min: PASSWORD_LENGTH_MIN })}</div>
			<input
				name="new_password"
				type="password"
				bind:value={new_password}
				placeholder={texts.replacement_password_placeholder()}
				autocomplete="new-password"
				readonly={auth_state.verifying}
			/>
		</label>
		{#if form_state.show('new_password') && new_password && too_short}
			<p class="negative_60 font_size_sm mt_0 mb_xs">
				{texts.password_too_short({ min: PASSWORD_LENGTH_MIN })}
			</p>
		{:else if form_state.show('new_password') && too_long}
			<p class="negative_60 font_size_sm mt_0 mb_xs">
				{texts.password_too_long({ max: PASSWORD_LENGTH_MAX })}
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
		{#if form_state.show('password_confirm') &&
			new_password &&
			password_confirm &&
			!passwords_match
		}
			<p class="negative_60 font_size_sm mt_0 mb_xs">{texts.passwords_do_not_match()}</p>
		{/if}
	</fieldset>
	<div class="row gap_sm">
		<PendingButton
			pending={auth_state.verifying}
			onclick={handle_password_change}
			class={auth_state.verify_error ? 'palette_c' : ''}
		>
			{texts.change_password()}
		</PendingButton>
	</div>
	{#if auth_state.verify_error}
		<p role="alert" class="negative_60 font_size_sm mt_xs mb_0">
			{format_auth_error(auth_state.verify_error, texts)}
		</p>
	{/if}
</form>
