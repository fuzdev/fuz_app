/**
 * Reactive state for the consentful-role-grants offer flow.
 *
 * One offer cache, keyed by id, is seeded by the RPC find and history actions
 * and kept live by the role-grant-offer WebSocket notifications. `incoming`,
 * `outgoing`, and `history` are views derived from it.
 *
 * It opens no connection of its own. The consumer adapts its typed client with
 * `create_role_grant_offers_rpc_adapter`, and passes each notification its WebSocket receives to
 * `apply_notification`, directly or through `subscribe`.
 *
 * Each RPC verb has a slot for its pending state and error. `accept`, `decline`,
 * and `retract` are keyed by offer id, so each row carries its own. Only the
 * `create` slot's `data` holds anything, the new offer. Each verb merges the
 * offer it is answered with into the cache, so the views change whether or not
 * its notification arrives.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import { AsyncSlot } from './async_slot.svelte.ts';
import { KeyedAsyncSlot } from './keyed_async_slot.svelte.ts';
import { is_iso8601_seconds_live } from '../timestamp.ts';
import { jsonrpc_errors } from '../http/jsonrpc_errors.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { RoleGrantOfferJson } from '../auth/role_grant_offer_schema.ts';
import {
	GRANT_SCOPE_PAIRED_MESSAGE,
	is_grant_scope_paired,
	type RoleGrantOfferAcceptInput,
	type RoleGrantOfferAcceptOutput,
	type RoleGrantOfferCreateInput,
	type RoleGrantOfferCreateOutput,
	type RoleGrantOfferDeclineInput,
	type RoleGrantOfferDeclineOutput,
	type RoleGrantOfferHistoryInput,
	type RoleGrantOfferHistoryOutput,
	type RoleGrantOfferFindInput,
	type RoleGrantOfferFindOutput,
	type RoleGrantOfferRetractInput,
	type RoleGrantOfferRetractOutput
} from '../auth/role_grant_offer_action_specs.ts';
import {
	ROLE_GRANT_OFFER_ACCEPTED_NOTIFICATION_METHOD,
	ROLE_GRANT_OFFER_DECLINED_NOTIFICATION_METHOD,
	ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD,
	ROLE_GRANT_OFFER_RETRACTED_NOTIFICATION_METHOD,
	ROLE_GRANT_OFFER_SUPERSEDE_NOTIFICATION_METHOD,
	ROLE_GRANT_REVOKED_NOTIFICATION_METHOD
} from '../auth/role_grant_offer_notifications.ts';

/**
 * The scope of an offer: global (both absent / `null`) or scoped (both set).
 * `scope_kind` and `scope_id` are paired on the wire — a lone `scope_id` is an
 * `invalid_params` refusal — so the pair is one union rather than two optional
 * fields.
 */
export type RoleGrantOfferScope =
	{ scope_kind?: null; scope_id?: null } | { scope_kind: string; scope_id: Uuid };

/**
 * Params for `submit_create` — `RoleGrantOfferCreateInput` with its scope as
 * the paired `RoleGrantOfferScope`, so a lone `scope_id` is a type error.
 */
export type RoleGrantOfferCreateParams = Omit<
	RoleGrantOfferCreateInput,
	'scope_kind' | 'scope_id'
> &
	RoleGrantOfferScope;

export const role_grant_offers_state_context = create_context<RoleGrantOffersState>();

/**
 * The RPC methods `RoleGrantOffersState` calls. Each throws on failure.
 * `create_role_grant_offers_rpc_adapter` builds one.
 */
export interface RoleGrantOffersRpc {
	find: (params?: RoleGrantOfferFindInput) => Promise<RoleGrantOfferFindOutput>;
	history: (params?: RoleGrantOfferHistoryInput) => Promise<RoleGrantOfferHistoryOutput>;
	create: (params: RoleGrantOfferCreateInput) => Promise<RoleGrantOfferCreateOutput>;
	accept: (params: RoleGrantOfferAcceptInput) => Promise<RoleGrantOfferAcceptOutput>;
	decline: (params: RoleGrantOfferDeclineInput) => Promise<RoleGrantOfferDeclineOutput>;
	retract: (params: RoleGrantOfferRetractInput) => Promise<RoleGrantOfferRetractOutput>;
}

/**
 * The wire methods `create_role_grant_offers_rpc_adapter` calls. A typed throwing client has
 * them when its specs include the role grant offer actions: the `api` of
 * `create_frontend_rpc_client`, or `create_throwing_api` over a `create_rpc_client` Proxy.
 */
export interface RoleGrantOffersRpcApi {
	role_grant_offer_find: (input?: RoleGrantOfferFindInput) => Promise<RoleGrantOfferFindOutput>;
	role_grant_offer_history: (
		input?: RoleGrantOfferHistoryInput
	) => Promise<RoleGrantOfferHistoryOutput>;
	role_grant_offer_create: (
		input: RoleGrantOfferCreateInput
	) => Promise<RoleGrantOfferCreateOutput>;
	role_grant_offer_accept: (
		input: RoleGrantOfferAcceptInput
	) => Promise<RoleGrantOfferAcceptOutput>;
	role_grant_offer_decline: (
		input: RoleGrantOfferDeclineInput
	) => Promise<RoleGrantOfferDeclineOutput>;
	role_grant_offer_retract: (
		input: RoleGrantOfferRetractInput
	) => Promise<RoleGrantOfferRetractOutput>;
}

/**
 * The `RoleGrantOffersRpc` over a typed throwing RPC client. To add to one method, such as a
 * session check after an accept, spread the adapter and replace it.
 *
 * @example
 * ```ts
 * new RoleGrantOffersState({
 * 	rpc: create_role_grant_offers_rpc_adapter(api),
 * 	account_id: () => auth.account?.id ?? null,
 * 	actor_id: () => auth.actor?.id ?? null
 * });
 * ```
 */
export const create_role_grant_offers_rpc_adapter = (
	api: RoleGrantOffersRpcApi
): RoleGrantOffersRpc => ({
	find: (params) => api.role_grant_offer_find(params),
	history: (params) => api.role_grant_offer_history(params),
	create: (params) => api.role_grant_offer_create(params),
	accept: (params) => api.role_grant_offer_accept(params),
	decline: (params) => api.role_grant_offer_decline(params),
	retract: (params) => api.role_grant_offer_retract(params)
});

/** Narrow WS notification envelope — method + params, matching `JsonrpcNotification`. */
export interface RoleGrantOfferNotification {
	method: string;
	params: unknown;
}

/** Subscription primitive — consumer wires their WS receiver; returns a disposer. */
export type RoleGrantOfferSubscribe = (
	handler: (notification: RoleGrantOfferNotification) => void
) => () => void;

export interface RoleGrantOffersStateOptions {
	rpc: RoleGrantOffersRpc;
	/**
	 * Reactive accessor for the current account id; returns `null` when logged out,
	 * which leaves `incoming` empty.
	 */
	account_id: () => string | null;
	/**
	 * Reactive accessor for the current actor id; returns `null` when unknown,
	 * which leaves `outgoing` empty.
	 */
	actor_id: () => string | null;
}

const is_terminal = (o: RoleGrantOfferJson): boolean =>
	o.accepted_at !== null ||
	o.declined_at !== null ||
	o.retracted_at !== null ||
	o.superseded_at !== null;

export class RoleGrantOffersState {
	readonly #rpc: RoleGrantOffersRpc;
	readonly #get_account_id: () => string | null;
	readonly #get_actor_id: () => string | null;

	readonly load = new AsyncSlot<void>();
	readonly load_history = new AsyncSlot<void>();
	readonly create = new AsyncSlot<RoleGrantOfferJson>();
	/** Per-offer accept, keyed by offer id. */
	readonly accept = new KeyedAsyncSlot<string>();
	/** Per-offer decline, keyed by offer id. */
	readonly decline = new KeyedAsyncSlot<string>();
	/** Per-offer retract, keyed by offer id. */
	readonly retract = new KeyedAsyncSlot<string>();

	#offers: Map<string, RoleGrantOfferJson> = $state.raw(new Map());
	/**
	 * Counts resets. An RPC's answer is merged only when none came since its call.
	 * The slot's signal can't tell: it also aborts on supersession, and a superseded
	 * call's answer still belongs in the cache.
	 */
	#reset_count = 0;

	/**
	 * Pending offers for the current account, soonest-expiring first. Expiry is
	 * judged when the view recomputes, so an offer that expires while listed stays
	 * until the cache or the account changes.
	 */
	readonly incoming: Array<RoleGrantOfferJson> = $derived.by(() => {
		const account_id = this.#get_account_id();
		if (!account_id) return [];
		const now = Date.now();
		const rows: Array<RoleGrantOfferJson> = [];
		for (const o of this.#offers.values()) {
			if (o.to_account_id !== account_id) continue;
			if (is_terminal(o)) continue;
			// end-of-second rule, so an offer isn't hidden during its last second, while
			// the server's raw-column `expires_at > NOW()` gate may still accept it
			if (!is_iso8601_seconds_live(o.expires_at, now)) continue;
			rows.push(o);
		}
		rows.sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
		return rows;
	});

	/** Pending offers from the current actor, newest-created first. Expiry is judged as `incoming` judges it. */
	readonly outgoing: Array<RoleGrantOfferJson> = $derived.by(() => {
		const actor_id = this.#get_actor_id();
		if (!actor_id) return [];
		const now = Date.now();
		const rows: Array<RoleGrantOfferJson> = [];
		for (const o of this.#offers.values()) {
			if (o.from_actor_id !== actor_id) continue;
			if (is_terminal(o)) continue;
			// end-of-second comparison, see `incoming`
			if (!is_iso8601_seconds_live(o.expires_at, now)) continue;
			rows.push(o);
		}
		rows.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
		return rows;
	});

	/** Every cached offer, newest-created first. */
	readonly history: Array<RoleGrantOfferJson> = $derived.by(() => {
		const rows = Array.from(this.#offers.values());
		rows.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
		return rows;
	});

	readonly incoming_count: number = $derived(this.incoming.length);

	/**
	 * Whether `offer` names another actor on the account — targeted
	 * (`to_actor_id` set) to an actor that isn't the current one. Only its
	 * target may accept or decline it; the server refuses the account's other
	 * actors with `role_grant_offer_actor_mismatch`. `false` when the current actor is
	 * unknown, leaving the decision to the server.
	 */
	is_for_another_actor(offer: RoleGrantOfferJson): boolean {
		const actor_id = this.#get_actor_id();
		return actor_id !== null && offer.to_actor_id !== null && offer.to_actor_id !== actor_id;
	}

	constructor(options: RoleGrantOffersStateOptions) {
		this.#rpc = options.rpc;
		this.#get_account_id = options.account_id;
		this.#get_actor_id = options.actor_id;
	}

	/**
	 * Merge the account's pending incoming offers into the cache. An offer the
	 * answer leaves out isn't dropped, such as one retracted while the socket was
	 * down: `fetch_history` brings its final state, on the page that holds it.
	 */
	async fetch(): Promise<void> {
		await this.load.run(async () => {
			const reset_count = this.#reset_count;
			const { offers } = await this.#rpc.find();
			if (reset_count !== this.#reset_count) return;
			this.#merge_offers(offers);
		});
	}

	/**
	 * Merge a page of offers sent and received, terminal ones included, into the
	 * cache. Pages accumulate there rather than replace each other.
	 */
	async fetch_history(options?: { limit?: number; offset?: number }): Promise<void> {
		await this.load_history.run(async () => {
			const reset_count = this.#reset_count;
			const { offers } = await this.#rpc.history(options);
			if (reset_count !== this.#reset_count) return;
			this.#merge_offers(offers);
		});
	}

	/**
	 * Issue a new offer and merge it into the cache.
	 *
	 * `to_actor_id` narrows the offer to one actor of `to_account_id`; without
	 * it, any of the account's actors may accept. An unpaired scope, reachable
	 * from untyped callers, fails without an RPC, as the server would refuse it.
	 *
	 * @returns the new offer; `undefined` on failure, with why on `create.error`,
	 *   and when another `submit_create` or `reset` supersedes this one, though the
	 *   server may have made the offer
	 */
	async submit_create(params: RoleGrantOfferCreateParams): Promise<RoleGrantOfferJson | undefined> {
		return this.create.run(async () => {
			if (!is_grant_scope_paired(params)) {
				// the refusal the server would send, so the slot's error reads the same
				throw jsonrpc_errors.invalid_params(GRANT_SCOPE_PAIRED_MESSAGE);
			}
			const reset_count = this.#reset_count;
			const { offer } = await this.#rpc.create(params);
			if (reset_count === this.#reset_count) this.#merge_offers([offer]);
			return offer;
		});
	}

	/** Accept an offer; stamps it terminal in the cache and drops any siblings the server superseded. */
	async submit_accept(offer_id: Uuid): Promise<void> {
		await this.accept.run(offer_id, async () => {
			const reset_count = this.#reset_count;
			const result = await this.#rpc.accept({ offer_id });
			if (reset_count !== this.#reset_count) return;
			this.#merge_offers([result.offer]);
			// the server superseded these siblings and notifies only their grantors,
			// so no notification will drop them here
			for (const sibling_id of result.superseded_offer_ids) {
				this.#remove_offer(sibling_id);
			}
		});
	}

	/** Decline an offer; stamps the declined offer the server returns into the cache. */
	async submit_decline(offer_id: Uuid, reason?: string | null): Promise<void> {
		await this.decline.run(offer_id, async () => {
			const reset_count = this.#reset_count;
			const { offer } = await this.#rpc.decline({ offer_id, reason });
			if (reset_count !== this.#reset_count) return;
			this.#merge_offers([offer]);
		});
	}

	/** Retract an offer; stamps the retracted offer the server returns into the cache. */
	async submit_retract(offer_id: Uuid): Promise<void> {
		await this.retract.run(offer_id, async () => {
			const reset_count = this.#reset_count;
			const { offer } = await this.#rpc.retract({ offer_id });
			if (reset_count !== this.#reset_count) return;
			this.#merge_offers([offer]);
		});
	}

	/**
	 * Pass every notification `subscribe_fn` delivers to `apply_notification`.
	 * Returns the disposer `subscribe_fn` gave.
	 */
	subscribe(subscribe_fn: RoleGrantOfferSubscribe): () => void {
		return subscribe_fn((notification) => {
			this.apply_notification(notification);
		});
	}

	/**
	 * Merge the offer a WS notification carries into the cache. A notification
	 * of another method, `role_grant_revoked` included, or without a readable
	 * offer, is ignored.
	 */
	apply_notification(notification: RoleGrantOfferNotification): void {
		switch (notification.method) {
			case ROLE_GRANT_OFFER_RECEIVED_NOTIFICATION_METHOD:
			case ROLE_GRANT_OFFER_RETRACTED_NOTIFICATION_METHOD:
			case ROLE_GRANT_OFFER_ACCEPTED_NOTIFICATION_METHOD:
			case ROLE_GRANT_OFFER_DECLINED_NOTIFICATION_METHOD:
			case ROLE_GRANT_OFFER_SUPERSEDE_NOTIFICATION_METHOD: {
				const params = notification.params;
				if (!params || typeof params !== 'object' || !('offer' in params)) return;
				const offer = params.offer;
				if (!is_role_grant_offer_like(offer)) return;
				this.#merge_offers([offer]);
				return;
			}
			case ROLE_GRANT_REVOKED_NOTIFICATION_METHOD:
				// role_grant_revoked is a role-grant-lifecycle event — the offer cache
				// is unaffected. The app's handler runs `AuthState.recheck_session`,
				// whose `valid` answer refreshes the role grants.
				return;
			default:
				// unrelated notifications — ignore silently.
				return;
		}
	}

	/**
	 * Clear the cache and reset every slot. An RPC still in flight merges nothing
	 * when it answers. Call it when the account changes: `history` isn't filtered by
	 * account.
	 */
	reset(): void {
		this.#reset_count++;
		this.load.reset();
		this.load_history.reset();
		this.create.reset();
		this.accept.reset();
		this.decline.reset();
		this.retract.reset();
		this.#offers = new Map();
	}

	/**
	 * Merge offers into the cache by id. A terminal offer is never replaced by
	 * a pending one, so a late notification or seed can't revive it. An offer
	 * `#remove_offer` dropped has no such guard.
	 */
	#merge_offers(offers: ReadonlyArray<RoleGrantOfferJson>): void {
		const next = new Map(this.#offers);
		for (const offer of offers) {
			const known = next.get(offer.id);
			if (known && is_terminal(known) && !is_terminal(offer)) continue;
			next.set(offer.id, offer);
		}
		this.#offers = next;
	}

	#remove_offer(offer_id: string): void {
		if (!this.#offers.has(offer_id)) return;
		const next = new Map(this.#offers);
		next.delete(offer_id);
		this.#offers = next;
	}
}

const is_role_grant_offer_like = (value: unknown): value is RoleGrantOfferJson =>
	!!value &&
	typeof value === 'object' &&
	typeof (value as RoleGrantOfferJson).id === 'string' &&
	typeof (value as RoleGrantOfferJson).to_account_id === 'string' &&
	typeof (value as RoleGrantOfferJson).from_actor_id === 'string';
