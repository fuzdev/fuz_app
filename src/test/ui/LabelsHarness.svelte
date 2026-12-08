<script lang="ts">
	/**
	 * Test harness: sets `fuz_app_labels_context` from a switchable locale and
	 * renders a `Datatable` with no rows and an `OpenSignupToggle` whose RPC
	 * client the test supplies, for `fuz_app_labels` tests.
	 *
	 * @module
	 */

	import Datatable from '#lib/ui/Datatable.svelte';
	import OpenSignupToggle from '#lib/ui/OpenSignupToggle.svelte';
	import {
		app_settings_rpc_context,
		type AppSettingsRpc
	} from '#lib/ui/app_settings_state.svelte.ts';
	import { fuz_app_labels_context, type FuzAppLabels } from '#lib/ui/fuz_app_labels.ts';

	const {
		labels_by_locale,
		app_settings_rpc
	}: {
		labels_by_locale: Record<'en' | 'xx', FuzAppLabels>;
		app_settings_rpc: AppSettingsRpc;
	} = $props();

	// the app's locale state, switched by the button below
	let locale: 'en' | 'xx' = $state.raw('en');
	fuz_app_labels_context.set(() => labels_by_locale[locale]);
	// the harness mounts once with one client
	// svelte-ignore state_referenced_locally
	app_settings_rpc_context.set(() => app_settings_rpc);
</script>

<button
	type="button"
	class="switch-locale"
	onclick={() => (locale = locale === 'en' ? 'xx' : 'en')}
>
	switch
</button>
<Datatable
	columns={[{ key: 'id', label: 'id' }]}
	rows={[]}
	row_key={(row: { id: string }) => row.id}
/>
<OpenSignupToggle />
