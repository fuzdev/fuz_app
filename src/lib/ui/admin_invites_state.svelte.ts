/**
 * The admin's invites, a page at a time, and their create and delete, over an injected RPC adapter.
 *
 * No method throws: a failure is the `error` of its slot.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import type { Uuid } from '../primitive_schemas.ts';

import { AsyncSlot } from './async_slot.svelte.ts';
import { KeyedAsyncSlot } from './keyed_async_slot.svelte.ts';
import { ListPager } from './list_pager.svelte.ts';
import type { InviteWithUsernamesJson } from '../auth/invite_schema.ts';
import type {
	InviteCreateInput,
	InviteCreateOutput,
	InviteDeleteInput,
	InviteDeleteOutput,
	InviteListInput,
	InviteListOutput
} from '../auth/admin_action_specs.ts';

/**
 * The RPC methods `AdminInvitesState` calls. `create_admin_rpc_adapters` builds one from a typed
 * client.
 */
export interface AdminInvitesRpc {
	list: (params?: InviteListInput) => Promise<InviteListOutput>;
	create: (params: InviteCreateInput) => Promise<InviteCreateOutput>;
	delete: (params: InviteDeleteInput) => Promise<InviteDeleteOutput>;
}

/**
 * The accessor of the `AdminInvitesRpc`, usually set by `provide_admin_rpc_contexts`. `get()`
 * throws when no component above has set it.
 */
export const admin_invites_rpc_context = create_context<() => AdminInvitesRpc>();

export interface AdminInvitesStateOptions {
	/** The current RPC adapter, read again on each request. */
	get_rpc: () => AdminInvitesRpc;
}

export class AdminInvitesState {
	readonly #get_rpc: () => AdminInvitesRpc;

	/** The invites, newest first, a page at a time. */
	readonly pages: ListPager<InviteWithUsernamesJson> = new ListPager({
		fetch_page: (cursor) =>
			cursor === null ? this.#get_rpc().list() : this.#get_rpc().list({ cursor })
	});
	readonly create = new AsyncSlot<void>();
	/** Keyed by invite id. */
	readonly remove = new KeyedAsyncSlot<Uuid, void>();

	/** How many invites are loaded, which may not be all of them. */
	readonly invite_count: number = $derived(this.pages.items.length);
	/** How many loaded invites are unclaimed. */
	readonly unclaimed_count: number = $derived(this.pages.items.filter((i) => !i.claimed_at).length);

	constructor(options: AdminInvitesStateOptions) {
		this.#get_rpc = options.get_rpc;
	}

	/**
	 * Create an invite for an `email`, a `username`, or both, then reload the first page, where the
	 * new one lists. With neither, it fails.
	 *
	 * @returns whether the invite was created, `true` even when the reload fails
	 */
	async submit_create(email?: string, username?: string): Promise<boolean> {
		await this.create.run(async () => {
			await this.#get_rpc().create({ email: email ?? null, username: username ?? null });
		});
		if (!this.create.succeeded) return false;
		await this.pages.fetch();
		return true;
	}

	/** Delete an unclaimed invite and drop its row, keeping the loaded pages. */
	async submit_delete(id: Uuid): Promise<void> {
		await this.remove.run(id, async () => {
			await this.#get_rpc().delete({ invite_id: id });
		});
		if (this.remove.succeeded(id)) this.pages.remove((i) => i.id === id);
	}
}
