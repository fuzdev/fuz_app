/**
 * Every account's sessions, a page at a time, and the revokes of all of an account's sessions or
 * API tokens. It shares the `AdminAccountsRpc` adapter with `AdminAccountsState`.
 *
 * No method throws: a failure is the `error` of its slot.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';

import { KeyedAsyncSlot } from './keyed_async_slot.svelte.ts';
import { ListPager } from './list_pager.svelte.ts';
import type { AdminAccountsRpc } from './admin_accounts_state.svelte.ts';
import type { AdminSessionJson } from '../auth/audit_log_schema.ts';

export interface AdminSessionsStateOptions {
	/** The current RPC adapter, read again on each request. */
	get_rpc: () => AdminAccountsRpc;
}

export class AdminSessionsState {
	readonly #get_rpc: () => AdminAccountsRpc;

	/** The live sessions, newest first, a page at a time. */
	readonly pages: ListPager<AdminSessionJson> = new ListPager({
		fetch_page: (cursor) =>
			cursor === null ? this.#get_rpc().list_sessions() : this.#get_rpc().list_sessions({ cursor })
	});
	/** Keyed by account id. */
	readonly revoke_sessions = new KeyedAsyncSlot<Uuid, void>();
	/** Keyed by account id. */
	readonly revoke_tokens = new KeyedAsyncSlot<Uuid, void>();

	/** How many sessions are loaded, which may not be all of them. */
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
