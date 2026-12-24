/**
 * The admin app settings and their update, over an injected RPC adapter.
 *
 * No method throws: a failure is the `error` of its slot.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import { AsyncSlot } from './async_slot.svelte.ts';
import type { AppSettingsWithUsernameJson } from '../auth/app_settings_schema.ts';
import type {
	AppSettingsGetInput,
	AppSettingsGetOutput,
	AppSettingsUpdateInput,
	AppSettingsUpdateOutput
} from '../auth/admin_action_specs.ts';

/**
 * The RPC methods `AppSettingsState` calls. `create_admin_rpc_adapters` builds one from a typed
 * client.
 */
export interface AppSettingsRpc {
	get: (params?: AppSettingsGetInput) => Promise<AppSettingsGetOutput>;
	update: (params: AppSettingsUpdateInput) => Promise<AppSettingsUpdateOutput>;
}

/**
 * The accessor of the `AppSettingsRpc`. `provide_admin_rpc_contexts` sets it, and `get()` throws
 * when no component above has.
 */
export const app_settings_rpc_context = create_context<() => AppSettingsRpc>();

export interface AppSettingsStateOptions {
	/** The current RPC adapter, read again on each request. */
	get_rpc: () => AppSettingsRpc;
}

export class AppSettingsState {
	readonly #get_rpc: () => AppSettingsRpc;

	/** The slot of `fetch`. */
	readonly load = new AsyncSlot<void>();
	/** The slot of `update_open_signup`. */
	readonly update = new AsyncSlot<void>();

	/** `null` until a `fetch` or an update succeeds. */
	settings: AppSettingsWithUsernameJson | null = $state.raw(null);

	#updates_sent = 0;
	/** The latest update, by send order, whose answer was applied. */
	#update_applied = 0;

	constructor(options: AppSettingsStateOptions) {
		this.#get_rpc = options.get_rpc;
	}

	async fetch(): Promise<void> {
		await this.load.run(async (signal) => {
			const update_applied = this.#update_applied;
			const { settings } = await this.#get_rpc().get();
			// a superseded fetch must not overwrite a newer one's settings
			if (signal.aborted) return;
			// an update answered meanwhile, and this read may predate its write
			if (update_applied !== this.#update_applied) return;
			this.settings = settings;
		});
	}

	async update_open_signup(value: boolean): Promise<void> {
		const seq = ++this.#updates_sent;
		await this.update.run(async () => {
			const { settings } = await this.#get_rpc().update({ open_signup: value });
			// a superseded update still landed, so its answer counts unless a later one's was applied
			if (seq < this.#update_applied) return;
			this.#update_applied = seq;
			this.settings = settings;
		});
	}
}
