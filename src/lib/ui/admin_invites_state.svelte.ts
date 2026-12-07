/**
 * Reactive state for admin invite management.
 *
 * Flows every operation through an injected `AdminInvitesRpc` adapter — the
 * class stays decoupled from the concrete RPC client so tests can inject
 * plain-function stubs. Mirrors `AdminAccountsRpc` / `AuditLogRpc`.
 *
 * Holds three `AsyncSlot`s — `list` (the first page), `more` (each page after
 * it), and `create` (singular write) — plus one `KeyedAsyncSlot<Uuid>`
 * (`remove`) for the per-row delete with correct per-row supersession and
 * per-row error surfacing. `invite_list` is a keyset page
 * (`db/list_page.ts`): `fetch` loads the first page, replacing what was
 * loaded, and `fetch_more` appends the page after the last one while
 * `next_cursor` names it. Method names
 * use the `submit_*` prefix to avoid slot-name collisions (`delete` is
 * reserved at top-level positions; renamed for symmetry).
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import type { Uuid } from '../primitive_schemas.ts';

import { AsyncSlot } from './async_slot.svelte.ts';
import { KeyedAsyncSlot } from './keyed_async_slot.svelte.ts';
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

	readonly list = new AsyncSlot<void>();
	readonly more = new AsyncSlot<void>();
	readonly create = new AsyncSlot<void>();
	readonly remove = new KeyedAsyncSlot<Uuid, void>();

	/** The invites loaded so far, newest first. */
	invites: Array<InviteWithUsernamesJson> = $state.raw([]);
	/** The cursor of the page after the loaded ones, `null` once every invite is loaded. */
	next_cursor: string | null = $state.raw(null);

	/** The loaded invites, all of them once `has_more` is false. */
	readonly invite_count: number = $derived(this.invites.length);
	readonly unclaimed_count: number = $derived(this.invites.filter((i) => !i.claimed_at).length);
	readonly has_more: boolean = $derived(this.next_cursor !== null);

	constructor(options: AdminInvitesStateOptions) {
		this.#get_rpc = options.get_rpc;
	}

	/**
	 * Load the first page, replacing what was loaded and dropping a page in
	 * flight, and its error with it.
	 */
	async fetch(): Promise<void> {
		this.more.reset();
		await this.list.run(async (signal) => {
			const page = await this.#get_rpc().list();
			if (signal.aborted) return;
			this.invites = page.items;
			this.next_cursor = page.next_cursor;
		});
	}

	/** Append the next page, if there is one and no first page is loading. */
	async fetch_more(): Promise<void> {
		const cursor = this.next_cursor;
		if (cursor === null || this.list.loading) return;
		await this.more.run(async (signal) => {
			const page = await this.#get_rpc().list({ cursor });
			if (signal.aborted) return;
			this.invites = [...this.invites, ...page.items];
			this.next_cursor = page.next_cursor;
		});
	}

	/** Create an invite, then reload the first page, where the new one lists. */
	async submit_create(email?: string, username?: string): Promise<boolean> {
		await this.create.run(async () => {
			await this.#get_rpc().create({ email: email ?? null, username: username ?? null });
		});
		if (!this.create.succeeded) return false;
		await this.fetch();
		return true;
	}

	/**
	 * Delete an unclaimed invite and drop its row from the loaded pages, which
	 * stay loaded: a keyset cursor names a position, so the next page still
	 * starts after the last row loaded.
	 */
	async submit_delete(id: Uuid): Promise<void> {
		await this.remove.run(id, async () => {
			await this.#get_rpc().delete({ invite_id: id });
		});
		if (this.remove.succeeded(id)) this.invites = this.invites.filter((i) => i.id !== id);
	}
}
