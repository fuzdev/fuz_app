<script lang="ts">
	/**
	 * Test harness: an account page behind a session gate, over the given `AuthState`. It
	 * shows the password form while signed in, and the login form in its place otherwise.
	 *
	 * @module
	 */

	import { auth_state_context, type AuthState } from '#lib/ui/auth_state.svelte.ts';
	import LoginForm from '#lib/ui/LoginForm.svelte';
	import PasswordChangeForm from '#lib/ui/PasswordChangeForm.svelte';

	const { auth_state }: { auth_state: AuthState } = $props();

	// the harness mounts once with one state
	// svelte-ignore state_referenced_locally
	auth_state_context.set(auth_state);
</script>

{#if auth_state.verified}
	<PasswordChangeForm />
{:else}
	<LoginForm redirect_on_login={null} />
{/if}
