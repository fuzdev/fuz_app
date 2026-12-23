/**
 * Reactive state for managing the authenticated account's auth sessions on a
 * settings page. Reads and mutations flow through a narrow RPC adapter backed
 * by `auth/account_actions.ts`.
 *
 * Holds two `AsyncSlot`s — `list` for the fetch, `revoke_all` for the bulk
 * revoke — plus one `KeyedAsyncSlot<string, void>` (`revoke`) keyed by
 * `session_id` for per-row revoke (independent supersession across
 * concurrent rows; per-row error surfacing). Method names use the
 * `submit_*` prefix to avoid slot-name collisions.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import { AsyncSlot } from './async_slot.svelte.ts';
import { KeyedAsyncSlot } from './keyed_async_slot.svelte.ts';
import type { AuthSessionJson, SessionId } from '../auth/account_schema.ts';
import type {
	SessionListOutput,
	SessionRevokeAllOutput,
	SessionRevokeInput,
	SessionRevokeOutput
} from '../auth/account_action_specs.ts';

/**
 * Narrow RPC surface consumed by `AccountSessionsState`. Consumers adapt their
 * typed RPC client to this shape. Mirrors the other per-domain `*Rpc`
 * interfaces (`AdminAccountsRpc`, `AuditLogRpc`, `AdminInvitesRpc`): each
 * method takes its action's input as one params object typed from the action
 * spec, or nothing for an input-less one.
 *
 * The three methods wrap the corresponding action specs on
 * `auth/account_actions.ts`:
 *
 * - `list` → `account_session_list`
 * - `revoke` → `account_session_revoke` (IDOR-guarded by `account_id` server-side)
 * - `revoke_all` → `account_session_revoke_all`
 */
export interface AccountSessionsRpc {
	list: () => Promise<SessionListOutput>;
	revoke: (params: SessionRevokeInput) => Promise<SessionRevokeOutput>;
	revoke_all: () => Promise<SessionRevokeAllOutput>;
}

/**
 * Svelte context carrying the reactive `AccountSessionsRpc` accessor. Mirrors
 * the admin-side RPC contexts. `get()` throws when no provisioner ran above
 * the component — the adapter is required.
 */
export const account_sessions_rpc_context = create_context<() => AccountSessionsRpc>();

/**
 * The wire methods `create_account_sessions_rpc_adapter` calls — the typed
 * throwing Proxy from `create_frontend_rpc_client` satisfies it, structurally.
 */
export interface AccountSessionsRpcApi {
	account_session_list: () => Promise<SessionListOutput>;
	account_session_revoke: (input: SessionRevokeInput) => Promise<SessionRevokeOutput>;
	account_session_revoke_all: () => Promise<SessionRevokeAllOutput>;
}

/**
 * The `AccountSessionsRpc` over a typed throwing RPC client, for
 * `account_sessions_rpc_context`:
 *
 * ```ts
 * account_sessions_rpc_context.set(() => create_account_sessions_rpc_adapter(api));
 * ```
 *
 * @param api - the typed throwing Proxy from `create_frontend_rpc_client`
 * @returns the adapter, each method calling its action through `api`
 */
export const create_account_sessions_rpc_adapter = (
	api: AccountSessionsRpcApi
): AccountSessionsRpc => ({
	list: () => api.account_session_list(),
	revoke: (params) => api.account_session_revoke(params),
	revoke_all: () => api.account_session_revoke_all()
});

export interface AccountSessionsStateOptions {
	/**
	 * Reactive accessor for the RPC adapter. Matches the `get_rpc` pattern on
	 * the admin state classes.
	 */
	get_rpc: () => AccountSessionsRpc;
}

export class AccountSessionsState {
	readonly #get_rpc: () => AccountSessionsRpc;

	readonly list = new AsyncSlot<void>();
	readonly revoke = new KeyedAsyncSlot<string, void>();
	readonly revoke_all = new AsyncSlot<void>();

	sessions: Array<AuthSessionJson> = $state.raw([]);

	readonly active_count: number = $derived(this.sessions.length);

	constructor(options: AccountSessionsStateOptions) {
		this.#get_rpc = options.get_rpc;
	}

	async fetch(): Promise<void> {
		await this.list.run(async (signal) => {
			const { sessions } = await this.#get_rpc().list();
			// a superseded fetch must not overwrite a newer one's list
			if (signal.aborted) return;
			this.sessions = sessions;
		});
	}

	async submit_revoke(id: SessionId): Promise<void> {
		await this.revoke.run(id, async () => {
			await this.#get_rpc().revoke({ session_id: id });
		});
		if (this.revoke.succeeded(id)) await this.fetch();
	}

	async submit_revoke_all(): Promise<void> {
		await this.revoke_all.run(async () => {
			await this.#get_rpc().revoke_all();
		});
		if (this.revoke_all.succeeded) {
			// Current session is now revoked — next API call will 401.
			// Clear the local sessions cache so the UI shows the login page.
			this.sessions = [];
		}
	}
}
