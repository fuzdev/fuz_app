<script lang="ts">
	/**
	 * Test harness: provides `role_grant_offers_state_context` to a
	 * `RoleGrantOfferHistory`.
	 *
	 * @module
	 */

	import RoleGrantOfferHistory from '#lib/ui/RoleGrantOfferHistory.svelte';
	import {
		role_grant_offers_state_context,
		type RoleGrantOffersState
	} from '#lib/ui/role_grant_offers_state.svelte.ts';

	const {
		state,
		current_actor_id
	}: { state: RoleGrantOffersState; current_actor_id: string | null } = $props();

	// the harness mounts once with one state
	// svelte-ignore state_referenced_locally
	role_grant_offers_state_context.set(state);
</script>

<RoleGrantOfferHistory {current_actor_id} />
