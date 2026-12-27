/**
 * The logged-in account's sessions and their revokes, over an injected RPC adapter.
 *
 * No method throws: a failure is the `error` of its slot.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import { AsyncSlot } from './async_slot.svelte.ts';
import { KeyedAsyncSlot } from './keyed_async_slot.svelte.ts';
import type { AuthSessionJson, SessionId } from '../auth/account_schema.ts';
import type {
	AccountSessionFindOutput,
	AccountSessionRevokeAllOutput,
	AccountSessionRevokeInput,
	AccountSessionRevokeOutput
} from '../auth/account_action_specs.ts';

/** The RPC methods `AccountSessionsState` calls. `create_account_sessions_rpc_adapter` builds one. */
export interface AccountSessionsRpc {
	find: () => Promise<AccountSessionFindOutput>;
	revoke: (params: AccountSessionRevokeInput) => Promise<AccountSessionRevokeOutput>;
	revoke_all: () => Promise<AccountSessionRevokeAllOutput>;
}

/**
 * The accessor of the `AccountSessionsRpc`. `provide_admin_rpc_contexts` doesn't set it, and
 * `get()` throws when no component above has.
 */
export const account_sessions_rpc_context = create_context<() => AccountSessionsRpc>();

/**
 * The wire methods `create_account_sessions_rpc_adapter` calls. The `api` of
 * `create_frontend_rpc_client` has them when its specs include the account actions.
 */
export interface AccountSessionsRpcApi {
	account_session_find: () => Promise<AccountSessionFindOutput>;
	account_session_revoke: (input: AccountSessionRevokeInput) => Promise<AccountSessionRevokeOutput>;
	account_session_revoke_all: () => Promise<AccountSessionRevokeAllOutput>;
}

/**
 * The `AccountSessionsRpc` over a typed throwing RPC client.
 *
 * @example
 * ```ts
 * account_sessions_rpc_context.set(() => create_account_sessions_rpc_adapter(api));
 * ```
 */
export const create_account_sessions_rpc_adapter = (
	api: AccountSessionsRpcApi
): AccountSessionsRpc => ({
	find: () => api.account_session_find(),
	revoke: (params) => api.account_session_revoke(params),
	revoke_all: () => api.account_session_revoke_all()
});

export interface AccountSessionsStateOptions {
	/** The current RPC adapter, read again on each request. */
	get_rpc: () => AccountSessionsRpc;
}

export class AccountSessionsState {
	readonly #get_rpc: () => AccountSessionsRpc;

	readonly load = new AsyncSlot<void>();
	/** Keyed by session id. */
	readonly revoke = new KeyedAsyncSlot<string, void>();
	readonly revoke_all = new AsyncSlot<void>();

	sessions: Array<AuthSessionJson> = $state.raw([]);

	/** How many sessions are listed, which includes expired ones the server hasn't deleted yet. */
	readonly active_count: number = $derived(this.sessions.length);

	constructor(options: AccountSessionsStateOptions) {
		this.#get_rpc = options.get_rpc;
	}

	async fetch(): Promise<void> {
		await this.load.run(async (signal) => {
			const { sessions } = await this.#get_rpc().find();
			// a superseded fetch must not overwrite a newer one's list
			if (signal.aborted) return;
			this.sessions = sessions;
		});
	}

	/**
	 * Revoke one session, then refetch. For this browser's own (`is_current`), call
	 * `AuthState.logout` instead, which signs the tab out too.
	 */
	async submit_revoke(id: SessionId): Promise<void> {
		await this.revoke.run(id, async () => {
			await this.#get_rpc().revoke({ session_id: id });
		});
		if (this.revoke.succeeded(id)) await this.fetch();
	}

	/**
	 * Revoke every session of the account, this browser's included, and empty `sessions`. It leaves
	 * `AuthState` signed in: call `AuthState.logout` once `revoke_all.succeeded`, and
	 * `AuthState.check_session` if that returns `false`, since the session is already dead.
	 */
	async submit_revoke_all(): Promise<void> {
		await this.revoke_all.run(async () => {
			await this.#get_rpc().revoke_all();
		});
		if (this.revoke_all.succeeded) {
			// a fetch in flight may have read the list before the revoke
			this.load.abort();
			this.sessions = [];
		}
	}
}
