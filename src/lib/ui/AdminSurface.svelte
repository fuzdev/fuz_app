<!--
@component

The app's attack surface, fetched from `GET /api/surface` and shown in a `SurfaceExplorer`.

The server has that route only with `create_app_server`'s `surface_route` option on, and
answers it to admins alone.
-->
<script lang="ts">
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
