/**
 * Reactive state for admin session overview.
 *
 * Both the listing and the two revoke-all mutations flow through the shared
 * `AdminAccountsRpc` adapter (`list_sessions`, `session_revoke_all`,
 * `token_revoke_all`); the listing wraps the `admin_session_list` RPC
 * method.
 *
 * `admin_session_list` is a keyset page (`db/list_page.ts`), loaded through a
 * `ListPager` (`pages`), which holds the fetch slots.
 *
 * Holds two `KeyedAsyncSlot`s keyed by
 * `account_id` — `revoke_sessions` and `revoke_tokens`. Per-account
 * concurrent revokes are independent (clicking row B does not abort row A)
 * and per-row errors surface via `revoke_sessions.error(account_id)` /
 * `revoke_tokens.error(account_id)`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';

import { KeyedAsyncSlot } from './keyed_async_slot.svelte.ts';
import { ListPager } from './list_pager.svelte.ts';
import type { AdminAccountsRpc } from './admin_accounts_state.svelte.ts';
import type { AdminSessionJson } from '../auth/audit_log_schema.ts';

/**
 * Options for `AdminSessionsState`.
 *
 * The RPC adapter drives every operation (listing + the two revoke-all
 * mutations).
 */
export interface AdminSessionsStateOptions {
	/**
	 * Reactive accessor for the RPC adapter. Mirrors
	 * `AdminAccountsStateOptions.get_rpc` so a single adapter instance backs
	 * both states without tripping Svelte's `state_referenced_locally` warning.
	 */
	get_rpc: () => AdminAccountsRpc;
}

export class AdminSessionsState {
	readonly #get_rpc: () => AdminAccountsRpc;

	/** The live sessions, newest first, a page at a time. */
	readonly pages: ListPager<AdminSessionJson> = new ListPager({
		fetch_page: (cursor) =>
			cursor === null ? this.#get_rpc().list_sessions() : this.#get_rpc().list_sessions({ cursor })
	});
	readonly revoke_sessions = new KeyedAsyncSlot<Uuid, void>();
	readonly revoke_tokens = new KeyedAsyncSlot<Uuid, void>();

	/** How many sessions are loaded: every one once `pages.has_more` is false. */
	readonly active_count: number = $derived(this.pages.items.length);

	constructor(options: AdminSessionsStateOptions) {
		this.#get_rpc = options.get_rpc;
	}

	/** Revoke every session of an account and drop its rows, keeping the loaded pages. */
	async submit_revoke_sessions(account_id: Uuid): Promise<void> {
		await this.revoke_sessions.run(account_id, async () => {
			await this.#get_rpc().session_revoke_all({ account_id });
		});
		if (this.revoke_sessions.succeeded(account_id)) {
			this.pages.remove((s) => s.account_id === account_id);
		}
	}

	/** Revoke every API token of an account; its sessions, the listed rows, stay. */
	async submit_revoke_tokens(account_id: Uuid): Promise<void> {
		await this.revoke_tokens.run(account_id, async () => {
			await this.#get_rpc().token_revoke_all({ account_id });
		});
	}
}
