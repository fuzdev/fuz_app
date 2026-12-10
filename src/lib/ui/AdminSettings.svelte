<script lang="ts">
	/**
	 * Admin settings shell — composes `OpenSignupToggle`, the logged-in
	 * account line, and a confirm-protected logout button. No direct RPC
	 * calls; reads `auth_state_context` and delegates settings to its
	 * children.
	 *
	 * @module
	 */

	import SplitText from '@fuzdev/fuz_ui/SplitText.svelte';

	import { auth_state_context } from './auth_state.svelte.ts';
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';
	import OpenSignupToggle from './OpenSignupToggle.svelte';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';

	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const auth_state = auth_state_context.get();
</script>

<section>
	<h1>{texts.admin_settings()}</h1>
	<h2>{texts.admin_signup()}</h2>
	<OpenSignupToggle />
	<h2>{texts.admin_authentication()}</h2>
	{#if auth_state.account}
		{@const { username } = auth_state.account}
		<p>
			<SplitText text={texts.admin_logged_in_as_account} slots={['username']}>
				{#snippet children()}<strong>{username}</strong>{/snippet}
			</SplitText>
		</p>
	{:else}
		<p>{texts.admin_logged_in_via_cookie()}</p>
	{/if}
	<ConfirmButton
		onconfirm={async () => {
			await auth_state.logout();
		}}
		title={texts.log_out()}
		label={texts.log_out()}
	>
		{#snippet popover_button_content()}
			<span class="p_md">{texts.log_out()}</span>
		{/snippet}
	</ConfirmButton>
</section>
