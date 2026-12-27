/**
 * The admin account listing and its per-row writes, over an injected RPC adapter.
 *
 * No method throws: a failure is the `error` of its slot. The writes run in slots keyed by row, so
 * each row has its own pending state and error.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import type { Uuid } from '../primitive_schemas.ts';

import { AsyncSlot } from './async_slot.svelte.ts';
import { KeyedAsyncSlot } from './keyed_async_slot.svelte.ts';
import { type AdminAccountEntryJson, has_global_role } from '../auth/account_schema.ts';
import type { RoleName } from '../auth/role_schema.ts';
import type { RoleGrantOfferJson } from '../auth/role_grant_offer_schema.ts';
import type {
	AdminAccountFindInput,
	AdminAccountFindOutput,
	AccountDeleteInput,
	AccountDeleteOutput,
	AccountUndeleteInput,
	AccountUndeleteOutput,
	AccountLockoutClearInput,
	AccountLockoutClearOutput,
	AdminSessionFindInput,
	AdminSessionFindOutput,
	AdminSessionRevokeAllInput,
	AdminSessionRevokeAllOutput,
	AdminTokenRevokeAllInput,
	AdminTokenRevokeAllOutput
} from '../auth/admin_action_specs.ts';
import type {
	RoleGrantOfferCreateInput,
	RoleGrantOfferCreateOutput,
	RoleGrantOfferRetractInput,
	RoleGrantOfferRetractOutput,
	RoleGrantRevokeInput,
	RoleGrantRevokeOutput
} from '../auth/role_grant_offer_action_specs.ts';

/**
 * The RPC methods `AdminAccountsState` and `AdminSessionsState` call, each taking its action's
 * input. `create_admin_rpc_adapters` builds one from a typed client.
 */
export interface AdminAccountsRpc {
	find_accounts: (params?: AdminAccountFindInput) => Promise<AdminAccountFindOutput>;
	/**
	 * `account_delete`, with `account_id` required, because the action deletes the caller's own
	 * account without one.
	 */
	delete_account: (
		params: AccountDeleteInput & { account_id: Uuid }
	) => Promise<AccountDeleteOutput>;
	undelete_account: (params: AccountUndeleteInput) => Promise<AccountUndeleteOutput>;
	clear_lockout: (params: AccountLockoutClearInput) => Promise<AccountLockoutClearOutput>;
	find_sessions: (params?: AdminSessionFindInput) => Promise<AdminSessionFindOutput>;
	create_role_grant: (params: RoleGrantOfferCreateInput) => Promise<RoleGrantOfferCreateOutput>;
	revoke_role_grant: (params: RoleGrantRevokeInput) => Promise<RoleGrantRevokeOutput>;
	retract_offer: (params: RoleGrantOfferRetractInput) => Promise<RoleGrantOfferRetractOutput>;
	revoke_all_sessions: (params: AdminSessionRevokeAllInput) => Promise<AdminSessionRevokeAllOutput>;
	revoke_all_tokens: (params: AdminTokenRevokeAllInput) => Promise<AdminTokenRevokeAllOutput>;
}

/**
 * The accessor of the `AdminAccountsRpc`, usually set by `provide_admin_rpc_contexts`. `get()`
 * throws when no component above has set it.
 */
export const admin_accounts_rpc_context = create_context<() => AdminAccountsRpc>();

export interface AdminAccountsStateOptions {
	/** The current RPC adapter, read again on each request. */
	get_rpc: () => AdminAccountsRpc;
}

/**
 * The key in `AdminAccountsState.grant` of an offer of `role`. An offer to one actor has a key of
 * its own, so its pending state and error aren't those of an offer to the whole account.
 */
export const grant_key = (account_id: Uuid, role: RoleName, to_actor_id?: Uuid | null): string =>
	to_actor_id ? `${account_id}:${role}:${to_actor_id}` : `${account_id}:${role}`;

/**
 * Whether offering `role` globally to a listed account would be new: its row has no active global
 * grant of the role, and no pending global offer of it, whoever made it. A grant or offer scoped
 * to one resource doesn't count.
 *
 * The pending offers are taken as listed, which leaves out the expired ones. `now` applies to the
 * grants alone.
 */
export const can_offer_global_role = (
	entry: Pick<AdminAccountEntryJson, 'role_grants' | 'pending_offers'>,
	role: string,
	now: Date = new Date()
): boolean =>
	!has_global_role(entry.role_grants, role, now) &&
	!entry.pending_offers.some((o) => o.role === role && o.scope_id === null);

export class AdminAccountsState {
	readonly #get_rpc: () => AdminAccountsRpc;

	readonly load = new AsyncSlot<void>();
	/** Offer creation, keyed by `grant_key`. */
	readonly grant = new KeyedAsyncSlot<string, RoleGrantOfferJson>();
	/** Keyed by role grant id. */
	readonly revoke = new KeyedAsyncSlot<Uuid, void>();
	/** Keyed by offer id. */
	readonly retract = new KeyedAsyncSlot<Uuid, void>();
	/** Keyed by account id. */
	readonly soft_delete = new KeyedAsyncSlot<Uuid, void>();
	/** Keyed by account id. */
	readonly undelete = new KeyedAsyncSlot<Uuid, void>();
	/** Keyed by account id. */
	readonly lockout_clear = new KeyedAsyncSlot<Uuid, void>();

	accounts: Array<AdminAccountEntryJson> = $state.raw([]);
	grantable_roles: Array<RoleName> = $state.raw([]);
	/** Whether `fetch` lists soft-deleted accounts too. Set it with `set_show_deleted`, which refetches. */
	show_deleted: boolean = $state(false);

	/**
	 * How many accounts are listed. `fetch` loads one page, the oldest
	 * `ADMIN_ACCOUNT_FIND_LIMIT_DEFAULT` accounts, and nothing tells when there are more.
	 */
	readonly account_count: number = $derived(this.accounts.length);

	constructor(options: AdminAccountsStateOptions) {
		this.#get_rpc = options.get_rpc;
	}

	async fetch(): Promise<void> {
		await this.load.run(async (signal) => {
			const { accounts, grantable_roles } = await this.#get_rpc().find_accounts({
				include_deleted: this.show_deleted
			});
			// a superseded fetch must not overwrite a newer one's listing
			if (signal.aborted) return;
			this.accounts = accounts;
			this.grantable_roles = grantable_roles;
		});
	}

	/** Set `show_deleted` and refetch, unless it already has that value. */
	async set_show_deleted(value: boolean): Promise<void> {
		if (this.show_deleted === value) return;
		this.show_deleted = value;
		await this.fetch();
	}

	/** Soft-delete the account, then refetch. `submit_undelete` reverses it in part. */
	async submit_delete(account_id: Uuid): Promise<void> {
		await this.soft_delete.run(account_id, async () => {
			await this.#get_rpc().delete_account({ account_id });
		});
		if (this.soft_delete.succeeded(account_id)) await this.fetch();
	}

	/**
	 * Reactivate a soft-deleted account, then refetch. Its role grants are in force again. What the
	 * delete ended, such as its sessions, stays ended (`account_undelete_action_spec`).
	 */
	async submit_undelete(account_id: Uuid): Promise<void> {
		await this.undelete.run(account_id, async () => {
			await this.#get_rpc().undelete_account({ account_id });
		});
		if (this.undelete.succeeded(account_id)) await this.fetch();
	}

	/**
	 * Clear the account's login and password-change lockouts (`account_lockout_clear_action_spec`).
	 * It doesn't refetch, since the listing doesn't show them.
	 */
	async submit_lockout_clear(account_id: Uuid): Promise<void> {
		await this.lockout_clear.run(account_id, async () => {
			await this.#get_rpc().clear_lockout({ account_id });
		});
	}

	/**
	 * Offer the account a global `role`, then refetch. The role is granted once the recipient
	 * accepts.
	 *
	 * A repeat by the same admin refreshes their pending offer, keeping its id, and replaces its
	 * target: without `to_actor_id`, an offer to one actor becomes one to the whole account.
	 *
	 * @param to_actor_id - the one actor of the account who may accept, or any of them when omitted
	 * @returns the pending offer, or `undefined` when it failed or a newer call with the same `grant_key` replaced it
	 */
	async submit_grant(
		account_id: Uuid,
		role: RoleName,
		to_actor_id?: Uuid | null
	): Promise<RoleGrantOfferJson | undefined> {
		const key = grant_key(account_id, role, to_actor_id);
		const offer = await this.grant.run(key, async () => {
			const result = await this.#get_rpc().create_role_grant({
				to_account_id: account_id,
				role,
				...(to_actor_id ? { to_actor_id } : {})
			});
			return result.offer;
		});
		if (offer) await this.fetch();
		return offer;
	}

	/**
	 * Revoke a role grant, then refetch.
	 *
	 * @param actor_id - the actor that holds the grant
	 * @param reason - kept on the grant, and sent to its holder in the `role_grant_revoked` notification
	 */
	async submit_revoke(actor_id: Uuid, role_grant_id: Uuid, reason?: string | null): Promise<void> {
		await this.revoke.run(role_grant_id, async () => {
			await this.#get_rpc().revoke_role_grant({
				actor_id,
				role_grant_id,
				reason: reason ?? null
			});
		});
		if (this.revoke.succeeded(role_grant_id)) await this.fetch();
	}

	/**
	 * Retract a pending offer, then refetch. The server answers an offer that another actor made as
	 * not found.
	 */
	async submit_retract(offer_id: Uuid): Promise<void> {
		await this.retract.run(offer_id, async () => {
			await this.#get_rpc().retract_offer({ offer_id });
		});
		if (this.retract.succeeded(offer_id)) await this.fetch();
	}
}
