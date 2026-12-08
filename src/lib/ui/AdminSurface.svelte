<script lang="ts">
	/**
	 * Attack-surface viewer. Fetches `GET /api/surface` (REST — not RPC, since
	 * the surface dump exists outside the action surface) and delegates
	 * rendering to `SurfaceExplorer`. Surfaces a retry button on fetch
	 * failures. The server must opt in to the route
	 * (`create_app_server({surface_route: true})`), which is admin-only and
	 * refused to a narrowed API token.
	 *
	 * @module
	 */

	import { to_error_message } from '@fuzdev/fuz_util/error.ts';

	import type { AppSurface } from '../http/surface.ts';
	import SurfaceExplorer from './SurfaceExplorer.svelte';
	import { ui_fetch } from './ui_fetch.ts';

	let surface: AppSurface | null = $state.raw(null);
	let loading = $state.raw(true);
	let load_error_message: string | null = $state.raw(null);

	const load = async (): Promise<void> => {
		loading = true;
		load_error_message = null;
		try {
			const res = await ui_fetch('/api/surface');
			if (!res.ok) {
				load_error_message = `Failed to load surface: ${res.status}`;
				return;
			}
			surface = await res.json();
		} catch (e) {
			load_error_message = to_error_message(e, 'Unknown error');
		} finally {
			loading = false;
		}
	};

	void load();
</script>

<section>
	<h1>Surface</h1>
	<p class="text_50">API routes, middleware, schemas, environment, and events.</p>

	{#if loading}
		<p class="text_50">loading surface...</p>
	{:else if load_error_message}
		<p class="color_c_50">{load_error_message}</p>
		<button type="button" onclick={() => void load()}>retry</button>
	{:else if surface}
		<SurfaceExplorer {surface} />
	{/if}
</section>
