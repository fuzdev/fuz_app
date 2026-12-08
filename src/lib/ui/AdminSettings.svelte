<script lang="ts">
	/**
	 * Admin settings shell — composes `OpenSignupToggle`, the logged-in
	 * account line, and a confirm-protected logout button. No direct RPC
	 * calls; reads `auth_state_context` and delegates settings to its
	 * children.
	 *
	 * @module
	 */

	import { auth_state_context } from './auth_state.svelte.ts';
	import ConfirmButton from './ConfirmButton.svelte';
	import OpenSignupToggle from './OpenSignupToggle.svelte';
	import { fuz_app_labels_context } from './fuz_app_labels.ts';

	const get_labels = fuz_app_labels_context.get();
	const labels = $derived(get_labels());
	const auth_state = auth_state_context.get();

	// the username renders bold, so the sentence splits around a marker in its place
	// TODO use fuz_ui's `split_label` once fuz_app's fuz_ui has it
	const USERNAME_SLOT = '\u0000';
	const logged_in_as = $derived(
		labels.admin_logged_in_as_account({ username: USERNAME_SLOT }).split(USERNAME_SLOT)
	);
</script>

<section>
	<h1>{labels.admin_settings()}</h1>
	<h2>{labels.admin_signup()}</h2>
	<OpenSignupToggle />
	<h2>{labels.admin_authentication()}</h2>
	{#if auth_state.account}
		<p>
			{logged_in_as[0]}<strong>{auth_state.account.username}</strong>{logged_in_as[1]}
		</p>
	{:else}
		<p>{labels.admin_logged_in_via_cookie()}</p>
	{/if}
	<ConfirmButton
		onconfirm={async () => {
			await auth_state.logout();
		}}
		title={labels.log_out()}
		label={labels.log_out()}
	>
		{#snippet popover_button_content()}
			<span class="p_md">{labels.log_out()}</span>
		{/snippet}
	</ConfirmButton>
</section>
