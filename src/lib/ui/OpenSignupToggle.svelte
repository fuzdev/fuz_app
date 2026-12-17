<script lang="ts">
	/**
	 * Single checkbox bound to `AppSettings.open_signup`. Consumes
	 * `app_settings_rpc_context`; the toggle calls `app_settings_update` RPC
	 * via `AppSettingsState.update_open_signup`.
	 *
	 * The browser flips the box before the write lands, so once the write
	 * settles the box is re-synced to `settings` — after a failure it shows the
	 * server's state again, not the refused one.
	 *
	 * @module
	 */

	import { AppSettingsState, app_settings_rpc_context } from './app_settings_state.svelte.ts';
	import { fuz_app_texts_context } from './fuz_app_texts.ts';
	import { format_request_error } from './request_error.ts';

	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const get_rpc = app_settings_rpc_context.get();
	const app_settings = new AppSettingsState({ get_rpc });

	void app_settings.fetch();

	const toggle = async (input: HTMLInputElement): Promise<void> => {
		await app_settings.update_open_signup(input.checked);
		if (app_settings.settings) input.checked = app_settings.settings.open_signup;
	};
</script>

<div class="open-signup-toggle">
	{#if app_settings.list.loading}
		<p class="text_50">{texts.admin_loading_settings()}</p>
	{:else if app_settings.settings}
		<label class="row">
			<input
				type="checkbox"
				class="mr_lg"
				checked={app_settings.settings.open_signup}
				disabled={app_settings.update.loading}
				onchange={(e) => toggle(e.currentTarget)}
			/>
			<div>
				<div>{texts.admin_open_signup()}</div>
				<div class="text_60 font_size_sm">
					{#if app_settings.settings.open_signup}
						{texts.admin_open_signup_on()}
					{:else}
						{texts.admin_open_signup_off()}
					{/if}
				</div>
			</div>
		</label>
	{/if}
	{#if app_settings.list.error}
		<p class="negative_60">{format_request_error(app_settings.list.error, texts)}</p>
	{:else if app_settings.update.error}
		<p class="negative_60">{format_request_error(app_settings.update.error, texts)}</p>
	{/if}
</div>
