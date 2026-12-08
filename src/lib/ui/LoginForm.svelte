<script lang="ts">
	/**
	 * Username + password login form. Calls `AuthState.login` (which posts to
	 * `POST /api/account/login`) via the `auth_state_context`. On success
	 * navigates to `redirect_on_login`; surfaces 401 / 429 errors via
	 * `auth_state.verify_error`. Companion to `BootstrapForm` and `SignupForm`.
	 *
	 * @module
	 */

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
		 * Path to navigate to on successful login.
		 * @default '/'
		 */
		redirect_on_login?: string;
	} = $props();

	const auth_state = auth_state_context.get();
	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const username_label = $derived(username_label_prop ?? texts.username_or_email());
	const form_state = new FormState<'username' | 'password'>();

	let username = $state.raw('');
	let password = $state.raw('');

	const handle_login = async (): Promise<void> => {
		// while verifying the fields are `readonly` and the button `aria-disabled` —
		// `disabled` would drop focus to `<body>` — so Enter and clicks still land here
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
			await goto(redirect_on_login);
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
		void handle_login();
	}}
	{@attach form_state.form()}
>
	<label>
		<div class="title">{username_label}</div>
		<input
			name="username"
			type="text"
			bind:value={username}
			placeholder={username_label}
			autocomplete="username"
			readonly={auth_state.verifying}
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
			disabled={false}
			aria-disabled={auth_state.verifying}
			onclick={handle_login}
			class={auth_state.verify_error ? 'palette_c' : ''}
		>
			{texts.log_in()}
		</PendingButton>
	</div>
	{#if auth_state.verify_error}
		<p class="color_c_50 font_size_sm mt_xs mb_0">
			{format_auth_error(auth_state.verify_error, texts)}
		</p>
	{/if}
</form>
