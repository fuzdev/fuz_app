/**
 * Reactive state for admin session overview.
 *
 * Both the listing and the two revoke-all mutations flow through the shared
 * `AdminAccountsRpc` adapter (`list_sessions`, `session_revoke_all`,
 * `token_revoke_all`); the listing wraps the `admin_session_list` RPC
 * method.
 *
 * `admin_session_list` is a keyset page (`db/list_page.ts`): `fetch` loads the
 * first page into the `list` slot, replacing what was loaded, and
 * `fetch_more` appends the page after the last one, in the `more` slot, while
 * `next_cursor` names it.
 *
 * Holds the two fetch `AsyncSlot`s plus two `KeyedAsyncSlot`s keyed by
 * `account_id` — `revoke_sessions` and `revoke_tokens`. Per-account
 * concurrent revokes are independent (clicking row B does not abort row A)
 * and per-row errors surface via `revoke_sessions.error(account_id)` /
 * `revoke_tokens.error(account_id)`.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';

import { AsyncSlot } from './async_slot.svelte.ts';
import { KeyedAsyncSlot } from './keyed_async_slot.svelte.ts';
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

	readonly list = new AsyncSlot<void>();
	readonly more = new AsyncSlot<void>();
	readonly revoke_sessions = new KeyedAsyncSlot<Uuid, void>();
	readonly revoke_tokens = new KeyedAsyncSlot<Uuid, void>();

	/** The sessions loaded so far, newest first. */
	sessions: Array<AdminSessionJson> = $state.raw([]);
	/** The cursor of the page after the loaded ones, `null` once every session is loaded. */
	next_cursor: string | null = $state.raw(null);

	/** The loaded sessions, all of them once `has_more` is false. */
	readonly active_count: number = $derived(this.sessions.length);
	readonly has_more: boolean = $derived(this.next_cursor !== null);

	constructor(options: AdminSessionsStateOptions) {
		this.#get_rpc = options.get_rpc;
	}

	/**
	 * Load the first page, replacing what was loaded and dropping a page in
	 * flight, and its error with it.
	 */
	async fetch(): Promise<void> {
		this.more.reset();
		await this.list.run(async (signal) => {
			const page = await this.#get_rpc().list_sessions();
			if (signal.aborted) return;
			this.sessions = page.items;
			this.next_cursor = page.next_cursor;
		});
	}

	/** Append the next page, if there is one and no first page is loading. */
	async fetch_more(): Promise<void> {
		const cursor = this.next_cursor;
		if (cursor === null || this.list.loading) return;
		await this.more.run(async (signal) => {
			const page = await this.#get_rpc().list_sessions({ cursor });
			if (signal.aborted) return;
			this.sessions = [...this.sessions, ...page.items];
			this.next_cursor = page.next_cursor;
		});
	}

	/**
	 * Revoke every session of an account and drop its rows from the loaded
	 * pages, which stay loaded: a keyset cursor names a position, so the next
	 * page still starts after the last row loaded.
	 */
	async submit_revoke_sessions(account_id: Uuid): Promise<void> {
		await this.revoke_sessions.run(account_id, async () => {
			await this.#get_rpc().session_revoke_all({ account_id });
		});
		if (this.revoke_sessions.succeeded(account_id)) {
			this.sessions = this.sessions.filter((s) => s.account_id !== account_id);
		}
	}

	async submit_revoke_tokens(account_id: Uuid): Promise<void> {
		await this.revoke_tokens.run(account_id, async () => {
			await this.#get_rpc().token_revoke_all({ account_id });
		});
		if (this.revoke_tokens.succeeded(account_id)) await this.fetch();
	}
}
