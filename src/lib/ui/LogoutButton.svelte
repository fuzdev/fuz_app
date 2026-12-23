<!--
@component

A button that logs out (`AuthState.logout`), pending until that settles. Its content defaults to
the texts' `log_out`, and other props go to its `PendingButton`.

Needs `auth_state_context`.
-->
<script lang="ts">
	import type { ComponentProps, Snippet } from 'svelte';
	import PendingButton from '@fuzdev/fuz_ui/PendingButton.svelte';

	import { auth_state_context } from './auth_state.svelte.ts';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';

	const {
		onclick,
		children,
		...rest
	}: Omit<ComponentProps<typeof PendingButton>, 'pending' | 'onclick' | 'children'> & {
		/**
		 * Runs before the logout. Calling `preventDefault()` on its event skips the logout, but
		 * only synchronously, since the handler isn't awaited.
		 */
		onclick?: ComponentProps<typeof PendingButton>['onclick'];
		children?: Snippet;
	} = $props();

	const auth_state = auth_state_context.get();
	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());

	let pending = $state.raw(false);
</script>

<PendingButton
	{...rest}
	{pending}
	onclick={async (e) => {
		onclick?.(e);
		if (e.defaultPrevented) return;
		pending = true;
		try {
			await auth_state.logout();
		} finally {
			pending = false;
		}
	}}
>
	{#if children}{@render children()}{:else}{texts.log_out()}{/if}
</PendingButton>
