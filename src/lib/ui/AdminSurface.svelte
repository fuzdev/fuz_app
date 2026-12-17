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

	import type { AppSurface } from '../http/surface.ts';
	import SurfaceExplorer from './SurfaceExplorer.svelte';
	import { ui_fetch } from './ui_fetch.ts';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';
	import { AsyncSlot } from './async_slot.svelte.ts';
	import {
		format_request_error,
		ThrownRequestError,
		to_request_error_from_response
	} from './request_error.ts';

	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());

	const surface = new AsyncSlot<AppSurface>();

	const load = () =>
		surface.run(async (signal) => {
			const res = await ui_fetch('/api/surface', { signal });
			if (!res.ok) throw new ThrownRequestError(await to_request_error_from_response(res));
			return res.json();
		});

	void load();
</script>

<section>
	<h1>{texts.admin_surface()}</h1>
	<p class="text_50">{texts.admin_surface_intro()}</p>

	{#if surface.error}
		<p class="negative_60">{format_request_error(surface.error, texts)}</p>
		<button type="button" onclick={() => void load()}>{texts.admin_retry()}</button>
	{:else if surface.data}
		<SurfaceExplorer surface={surface.data} />
	{:else}
		<p class="text_50">{texts.admin_loading_surface()}</p>
	{/if}
</section>
