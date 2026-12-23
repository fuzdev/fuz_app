/**
 * Reactive state for admin app settings management.
 *
 * Flows every operation through an injected `AppSettingsRpc` adapter — mirrors
 * `AdminInvitesRpc` / `AuditLogRpc`. Tests can inject plain-function stubs
 * and consumers adapt their typed RPC client to the same shape.
 *
 * Holds two `AsyncSlot`s — `list` (the initial fetch) and `update` (the
 * `app_settings_update` write). Slots track status/error; the canonical
 * `settings` lives on the class so consumers don't unwrap `slot.data`.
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
 * Narrow RPC surface consumed by `AppSettingsState`. Consumers adapt their
 * typed RPC client to this shape. Method signatures track the wire spec
 * inputs/outputs directly so the adapter needs no casts.
 */
export interface AppSettingsRpc {
	get: (params?: AppSettingsGetInput) => Promise<AppSettingsGetOutput>;
	update: (params: AppSettingsUpdateInput) => Promise<AppSettingsUpdateOutput>;
}

/**
 * Svelte context carrying the reactive `AppSettingsRpc` accessor. Mirrors
 * `admin_accounts_rpc_context`. `get()` throws when no provisioner ran above
 * the component — the adapter is required.
 */
export const app_settings_rpc_context = create_context<() => AppSettingsRpc>();

export interface AppSettingsStateOptions {
	/** Reactive accessor for the RPC adapter. */
	get_rpc: () => AppSettingsRpc;
}

export class AppSettingsState {
	readonly #get_rpc: () => AppSettingsRpc;

	readonly list = new AsyncSlot<void>();
	readonly update = new AsyncSlot<void>();

	settings: AppSettingsWithUsernameJson | null = $state.raw(null);

	#updates_sent = 0;
	/** The latest update, by send order, whose answer was applied. */
	#update_applied = 0;

	constructor(options: AppSettingsStateOptions) {
		this.#get_rpc = options.get_rpc;
	}

	async fetch(): Promise<void> {
		await this.list.run(async (signal) => {
			const { settings } = await this.#get_rpc().get();
			// a superseded fetch must not overwrite a newer one's settings
			if (signal.aborted) return;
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
