/**
 * Reactive state for admin invite management.
 *
 * Flows every operation through an injected `AdminInvitesRpc` adapter — the
 * class stays decoupled from the concrete RPC client so tests can inject
 * plain-function stubs. Mirrors `AdminAccountsRpc` / `AuditLogRpc`.
 *
 * `invite_list` is a keyset page (`db/list_page.ts`), loaded through a
 * `ListPager` (`pages`), which holds the fetch slots. Beside it, one
 * `AsyncSlot` (`create`, singular write) and one `KeyedAsyncSlot<Uuid>`
 * (`remove`) for the per-row delete with correct per-row supersession and
 * per-row error surfacing. Method names
 * use the `submit_*` prefix to avoid slot-name collisions (`delete` is
 * reserved at top-level positions; renamed for symmetry).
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
 * Narrow RPC surface consumed by `AdminInvitesState`. Consumers adapt their
 * typed RPC client to this shape. `error.data.reason` on thrown errors
 * carries the `ERROR_INVITE_*` constant — handled by the caller when
 * user-friendly messages are needed. Method signatures track the wire
 * spec types directly so the adapter needs no casts.
 */
export interface AdminInvitesRpc {
	list: (params?: InviteListInput) => Promise<InviteListOutput>;
	create: (params: InviteCreateInput) => Promise<InviteCreateOutput>;
	delete: (params: InviteDeleteInput) => Promise<InviteDeleteOutput>;
}

/**
 * Svelte context carrying the reactive `AdminInvitesRpc` accessor. Mirrors
 * `admin_accounts_rpc_context`. `get()` throws when no provisioner ran above
 * the component — the adapter is required.
 */
export const admin_invites_rpc_context = create_context<() => AdminInvitesRpc>();

export interface AdminInvitesStateOptions {
	/** Reactive accessor for the RPC adapter. */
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
	readonly remove = new KeyedAsyncSlot<Uuid, void>();

	/** How many invites are loaded: every one once `pages.has_more` is false. */
	readonly invite_count: number = $derived(this.pages.items.length);
	/** How many loaded invites are unclaimed. */
	readonly unclaimed_count: number = $derived(this.pages.items.filter((i) => !i.claimed_at).length);

	constructor(options: AdminInvitesStateOptions) {
		this.#get_rpc = options.get_rpc;
	}

	/** Create an invite, then reload the first page, where the new one lists. */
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
