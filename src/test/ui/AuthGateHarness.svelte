<script lang="ts">
	/**
	 * Test harness: the signed-out gate an app puts in front of its auth forms, over
	 * the given `AuthState`. It shows the bootstrap form while the server needs one,
	 * and the login form otherwise.
	 *
	 * @module
	 */

	import { auth_state_context, type AuthState } from '#lib/ui/auth_state.svelte.ts';
	import BootstrapForm from '#lib/ui/BootstrapForm.svelte';
	import LoginForm from '#lib/ui/LoginForm.svelte';

	const { auth_state }: { auth_state: AuthState } = $props();

	// the harness mounts once with one state
	// svelte-ignore state_referenced_locally
	auth_state_context.set(auth_state);
</script>

{#if !auth_state.session_checked}
	<p>checking session</p>
{:else if auth_state.needs_bootstrap}
	<BootstrapForm />
{:else if !auth_state.verified}
	<LoginForm />
{:else}
	<p>signed in</p>
{/if}
