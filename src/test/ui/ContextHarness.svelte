<script lang="ts">
	/**
	 * Test harness: runs `setup` while it initializes, so the contexts it sets
	 * reach `component`, then renders `component` with `props`.
	 *
	 * @module
	 */

	import type { Component } from 'svelte';

	const {
		setup,
		component: Inner,
		props = {}
	}: {
		setup: () => void;
		component: Component<any>;
		props?: Record<string, unknown>;
	} = $props();

	// the harness mounts once with one setup
	// svelte-ignore state_referenced_locally
	setup();
</script>

<Inner {...props} />
