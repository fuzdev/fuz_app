/**
 * The presence verbs over `PresenceRegistry` (`actions/presence_registry.ts`):
 * watch, unwatch, hold, and release, as actions a consumer mounts on a
 * WebSocket endpoint with its own authorizer — the TS twin of the Rust spine's
 * `fuz_actions::presence`.
 *
 * A presence set's watchers hear the set's publishes and who is present. The
 * spine owns the verbs and the consumer supplies the authorizer, as with the
 * room verbs: `create_presence_actions` returns the handlers over the specs of
 * `actions/presence_action_specs.ts`, each WebSocket-only (mount them on a
 * `ws_endpoints` entry, never an RPC endpoint; a handler reached without a
 * connection answers `method_not_found`), actor-required, and without side
 * effects. Every verb takes a batch, `{set_ids}`, since a tab follows every
 * group it belongs to at once:
 *
 * - **`presence_watch`** watches each set the authorizer allows and answers
 *   each one's snapshot (`{snapshots}`, in the order named);
 * - **`presence_hold`** holds each set the authorizer allows, answering the sets
 *   held (`{set_ids}`): a set the connection holds already as the acting actor
 *   is answered held with no read, and the rest are reserved, read once, and
 *   admitted;
 * - **`presence_unwatch`** and **`presence_release`** end the connection's own
 *   watches and holds of the sets named, answering the sets they ended.
 *
 * A set the caller may not watch or hold, one an eviction reached in flight,
 * and one whose cap refused a new actor, are simply absent from the answer (the
 * IDOR mask), never an error. A batch names at most
 * `max_set_ids_per_request` ids, repeats included (`presence_set_ids_too_many`
 * past it), and each set once in its answer.
 *
 * ## The consumer's seams
 *
 * - **`PresenceAuthorize`** decides a batch with one read, for a watch or a
 *   hold (`PresenceAccess`): `{allow: true, scope, max_present}` carries the
 *   `RealtimeScope` the watch or hold is admitted under, for eviction, and for
 *   a hold an optional cap on actors present below the registry's. It gets the
 *   caller's ids and the database, never the request's role grants, and reads
 *   inside the reserve window, as `room_join`'s authorizer does.
 * - **Credentials** — `admit_credential_types` (required) names the credential
 *   types of the two that admit, watch and hold: `['session']` for sets a
 *   leaked API token must not hear or show itself in. Unwatch and release take
 *   any credential: they act only on what the connection's own watch or hold
 *   granted.
 * - **Rate limits.** Watch and hold carry the per-account class
 *   (`rate_limit: 'account'`), charged once per request however many sets it
 *   names: each runs the authorizer's one read.
 * - **Bounds** are the registry's: a batch that would pass the connection's
 *   watches or holds refuses whole (`presence_watch_limit`,
 *   `presence_hold_limit`), admitting none.
 * - **Server-side operations are no verbs.** The consumer calls
 *   `PresenceRegistry.evict` after its own authority change commits, queued
 *   with `queue_presence_evict`, and `PresenceRegistry.withdraw` when the actor
 *   takes back a hold it chose, queued with `queue_presence_withdraw` — each a
 *   revocation (`emit_revocation`), which runs on a commit and when the commit
 *   step fails. It publishes with `PresenceRegistry.publish` and
 *   `publish_to_actors` after its own write commits.
 *
 * ## A batch, step by step
 *
 * The dispatcher's account charge and input parse; bound and dedupe; for a
 * hold, the sets already held set aside; the registry's reserve (the batch is
 * now reachable by evictions); the authorizer's one read; then the request's
 * own signal — a client `cancel`, or its socket closing, answers
 * `request_cancelled` — and the registry's admit. A batch whose socket closes
 * mid-authorizer keeps running here, unlike the Rust one, whose request future
 * is dropped; its admit refuses (`connection_closed`, answered
 * `request_cancelled`), so it admits nothing either way.
 *
 * @module
 */

import type { Uuid } from '../primitive_schemas.ts';
import type { Db } from '../db/db.ts';
import { jsonrpc_errors, type ThrownJsonrpcError } from '../http/jsonrpc_errors.ts';
import { emit_revocation, type EmitAfterCommitContext } from '../http/pending_effects.ts';
import { rpc_action, type ActionActorContext, type RpcAction } from './action_types.ts';
import {
	DEFAULT_PRESENCE_MAX_SET_IDS_PER_REQUEST,
	ERROR_PRESENCE_HOLD_LIMIT,
	ERROR_PRESENCE_SET_IDS_TOO_MANY,
	ERROR_PRESENCE_WATCH_LIMIT,
	presence_hold_action_spec,
	presence_release_action_spec,
	presence_unwatch_action_spec,
	presence_watch_action_spec,
	to_presence_admit_action_spec,
	type PresenceActionSpecsOptions,
	type PresenceSetId
} from './presence_action_specs.ts';
import type {
	PresenceError,
	PresenceEvictTarget,
	PresenceHoldAdmit,
	PresenceRegistry,
	PresenceWatchAdmit
} from './presence_registry.ts';
import type { EvictReason } from './room_action_specs.ts';
import type { RealtimeScope } from './room_registry.ts';
import { admit_in_place, request_cancelled, require_connection } from './hub_flow.ts';

/** Which access an authorizer decides: a watch (the set's audience) or a hold (presence in it). */
export type PresenceAccess = 'watch' | 'hold';

/**
 * What `PresenceAuthorize` decides on: who asks, for which sets and access —
 * the caller's identity, never its authority (`RoomAuthorizeInput` says why).
 * The sets are in the batch's order, each once.
 */
export interface PresenceAuthorizeInput {
	readonly actor_id: Uuid;
	readonly account_id: Uuid;
	readonly set_ids: ReadonlyArray<PresenceSetId>;
	readonly access: PresenceAccess;
}

/**
 * An authorizer's answer for one set, the twin of the Rust `PresenceVerdict`:
 * `{allow: false}` leaves the set absent from the answer, as a missing set is;
 * `{allow: true}` admits under `scope` (eviction's handle on it), and
 * `max_present`, a non-negative integer, lowers the registry's cap for a hold
 * that would make its actor present — a watch ignores it, and any other value
 * is a bug the hold throws on (`PresenceRegistry.admit_holds`).
 */
export type PresenceVerdict =
	| { readonly allow: false }
	| {
			readonly allow: true;
			readonly scope?: RealtimeScope | null;
			readonly max_present?: number | null;
	  };

/**
 * The consumer's decision on a batch of watches or holds, with one read.
 *
 * Runs between the registry's reserve and admit, so an eviction landing while
 * it reads still reaches the batch. It reads through `db`, the request's
 * pool-level client, under READ COMMITTED, and must only read. **Authority is
 * read through `db`, inside the reserve window, never from the request**: the
 * dispatcher's role grants predate the reserve. It answers one verdict per
 * set, in `input.set_ids`' order; a list of another length is a bug, answered
 * `internal_error` and admitting none. A set it doesn't know is
 * `{allow: false}`. A throw is a hard failure, answered as it is.
 */
export interface PresenceAuthorize {
	readonly authorize: (
		input: PresenceAuthorizeInput,
		db: Db
	) => Array<PresenceVerdict> | Promise<Array<PresenceVerdict>>;
}

/** The capabilities the presence verbs run on. */
export interface PresenceActionsDeps {
	/** The registry, over the connection registry of the WebSocket endpoint the verbs are mounted on. */
	readonly registry: PresenceRegistry;
	readonly authorize: PresenceAuthorize;
}

/**
 * Options for `create_presence_actions`: the credential types watch and hold
 * take (`PresenceActionSpecsOptions`), and the batch bound.
 */
export interface PresenceActionsOptions extends PresenceActionSpecsOptions {
	/**
	 * The most set ids one request names, repeats included, a positive integer.
	 * Default `DEFAULT_PRESENCE_MAX_SET_IDS_PER_REQUEST`. Twin of the Rust
	 * `PresenceSpecSetOptions::max_set_ids_per_request`.
	 */
	readonly max_set_ids_per_request?: number;
}

/**
 * Queue an eviction of `target` from `registry` with `reason` on `ctx`'s
 * post-commit queue (`PresenceRegistry.evict`): it runs once the request's
 * transaction commits, and also when its commit step fails; a handler throw
 * drops it. How a consumer's action that takes authority away — a member
 * removed, a group deleted — ends the holds and watches admitted on it. Twin
 * of the Rust `fuz_actions::presence::queue_presence_evict`.
 *
 * @param ctx - the request's context, carrying its `post_commit_effects`
 * @param registry - the registry to evict from
 * @param target - what to evict
 * @param reason - what the evicted hear
 * @mutates `ctx.post_commit_effects` - appends the eviction
 */
export const queue_presence_evict = (
	ctx: EmitAfterCommitContext,
	registry: PresenceRegistry,
	target: PresenceEvictTarget,
	reason: EvictReason
): void => {
	emit_revocation(ctx, () => {
		registry.evict(target, reason);
	});
};

/**
 * Queue a withdrawal of `actor_id`'s holds of `set_id` from `registry`
 * (`PresenceRegistry.withdraw`) on `ctx`'s post-commit queue: it runs once the
 * request's transaction commits, and also when its commit step fails, as
 * `queue_presence_evict` does; a handler throw drops it. How a consumer's
 * action that takes back a hold the actor chose — a member hiding from a
 * roster — ends those holds while the actor's watches stay. Twin of the Rust
 * `fuz_actions::presence::queue_presence_withdraw`.
 *
 * @param ctx - the request's context, carrying its `post_commit_effects`
 * @param registry - the registry to withdraw from
 * @param actor_id - the actor whose holds end
 * @param set_id - the set they end in
 * @mutates `ctx.post_commit_effects` - appends the withdrawal
 */
export const queue_presence_withdraw = (
	ctx: EmitAfterCommitContext,
	registry: PresenceRegistry,
	actor_id: Uuid,
	set_id: PresenceSetId
): void => {
	emit_revocation(ctx, () => {
		registry.withdraw(actor_id, set_id);
	});
};

/**
 * The answer for a registry refusal — the codes and reasons of the Rust
 * `presence_error`.
 *
 * @param error - the registry's refusal
 * @returns the error to throw
 */
export const to_presence_jsonrpc_error = (error: PresenceError): ThrownJsonrpcError => {
	switch (error) {
		// the socket is closing; nothing will read this
		case 'connection_closed':
			return request_cancelled();
		case 'watch_limit':
			return jsonrpc_errors.conflict('too many watches', { reason: ERROR_PRESENCE_WATCH_LIMIT });
		case 'hold_limit':
			return jsonrpc_errors.conflict('too many holds', { reason: ERROR_PRESENCE_HOLD_LIMIT });
	}
};

/**
 * `set_ids` bounded at `max`, repeats included, then each once in the order
 * first named.
 *
 * @returns the sets
 * @throws ThrownJsonrpcError `invalid_params` with `presence_set_ids_too_many`
 *   past the bound
 */
export const to_bounded_set_ids = (
	set_ids: ReadonlyArray<PresenceSetId>,
	max: number
): Array<PresenceSetId> => {
	if (set_ids.length > max) {
		throw jsonrpc_errors.invalid_params(`set_ids names at most ${max} sets`, {
			reason: ERROR_PRESENCE_SET_IDS_TOO_MANY
		});
	}
	return [...new Set(set_ids)];
};

/**
 * Build the presence verbs (module doc), ready for a WebSocket endpoint's
 * action list — beside `presence_notification_actions`
 * (`actions/presence_action_specs.ts`) for the surface to list what the
 * registry pushes.
 *
 * @param deps - the registry and the authorizer
 * @param options - the credential types watch and hold take, and the batch bound
 * @returns the actions, in `all_presence_action_specs` order
 * @throws Error when `max_set_ids_per_request` is not a positive integer
 */
export const create_presence_actions = (
	deps: PresenceActionsDeps,
	options: PresenceActionsOptions
): Array<RpcAction> => {
	const { registry, authorize } = deps;
	const max = options.max_set_ids_per_request ?? DEFAULT_PRESENCE_MAX_SET_IDS_PER_REQUEST;
	if (!Number.isSafeInteger(max) || max < 1) {
		throw new Error(
			`create_presence_actions: max_set_ids_per_request must be a positive integer, got ${max}`
		);
	}

	/** The authorizer's verdicts, checked to be one per set, and the request still live. */
	const verdicts_for = async (
		ctx: ActionActorContext,
		method: string,
		set_ids: ReadonlyArray<PresenceSetId>,
		access: PresenceAccess
	): Promise<Array<PresenceVerdict>> => {
		const verdicts = await authorize.authorize(
			{ actor_id: ctx.auth.actor.id, account_id: ctx.auth.account.id, set_ids, access },
			ctx.db
		);
		if (verdicts.length !== set_ids.length) {
			ctx.log.error(
				`[${method}] a presence authorizer answered a verdict count other than the batch's`,
				{ sets: set_ids.length, verdicts: verdicts.length }
			);
			throw jsonrpc_errors.internal_error('presence authorization failed');
		}
		// a client `cancel`, or its socket closing, while the authorizer read
		if (ctx.signal.aborted) throw request_cancelled();
		return verdicts;
	};

	return [
		rpc_action(
			to_presence_admit_action_spec(presence_watch_action_spec, options),
			async (input, ctx) => {
				const set_ids = to_bounded_set_ids(input.set_ids, max);
				const connection_id = require_connection(
					ctx.connection_id,
					presence_watch_action_spec.method
				);
				if (set_ids.length === 0) return { snapshots: [] };
				const reserved = registry.reserve_watches(connection_id, ctx.auth.actor.id, set_ids);
				if (!reserved.ok) throw to_presence_jsonrpc_error(reserved.error);
				const pending = reserved.value;
				try {
					const verdicts = await verdicts_for(
						ctx,
						presence_watch_action_spec.method,
						set_ids,
						'watch'
					);
					const entries = pending.map((watch, place): PresenceWatchAdmit | null => {
						const verdict = verdicts[place];
						return verdict?.allow ? { pending: watch, scope: verdict.scope ?? null } : null;
					});
					const snapshots = admit_in_place(entries, (allowed) => {
						const admitted = registry.admit_watches(allowed);
						if (!admitted.ok) throw to_presence_jsonrpc_error(admitted.error);
						return admitted.value;
					});
					return { snapshots: snapshots.filter((snapshot) => snapshot !== null) };
				} finally {
					// a no-op once admitted; otherwise the watch leaves nothing in flight
					for (const p of pending) p.withdraw();
				}
			}
		),
		rpc_action(presence_unwatch_action_spec, (input, ctx) => {
			const set_ids = to_bounded_set_ids(input.set_ids, max);
			const connection_id = require_connection(
				ctx.connection_id,
				presence_unwatch_action_spec.method
			);
			return { set_ids: set_ids.filter((set_id) => registry.unwatch(connection_id, set_id)) };
		}),
		rpc_action(
			to_presence_admit_action_spec(presence_hold_action_spec, options),
			async (input, ctx) => {
				const set_ids = to_bounded_set_ids(input.set_ids, max);
				const connection_id = require_connection(
					ctx.connection_id,
					presence_hold_action_spec.method
				);
				const actor_id = ctx.auth.actor.id;
				// a set this connection holds already as the actor is answered held,
				// with no read, so a repeat tells the set nothing
				const held: Set<PresenceSetId> = new Set();
				const rest: Array<PresenceSetId> = [];
				for (const set_id of set_ids) {
					if (registry.holds(connection_id, actor_id, set_id)) held.add(set_id);
					else rest.push(set_id);
				}
				if (rest.length > 0) {
					const reserved = registry.reserve_holds(connection_id, actor_id, rest);
					if (!reserved.ok) throw to_presence_jsonrpc_error(reserved.error);
					const pending = reserved.value;
					try {
						const verdicts = await verdicts_for(
							ctx,
							presence_hold_action_spec.method,
							rest,
							'hold'
						);
						const entries = pending.map((hold, place): PresenceHoldAdmit | null => {
							const verdict = verdicts[place];
							return verdict?.allow
								? {
										pending: hold,
										scope: verdict.scope ?? null,
										max_present: verdict.max_present ?? null
									}
								: null;
						});
						const admitted = admit_in_place(entries, (allowed) => {
							const result = registry.admit_holds(allowed);
							if (!result.ok) throw to_presence_jsonrpc_error(result.error);
							return result.value;
						});
						for (const answer of admitted) if (answer) held.add(answer.set_id);
						// a set held before the read may have lost its hold during it (an
						// eviction or a withdrawal, told by `presence_hold_lost`): answered
						// only while still held, so the answer never names a set already lost
						for (const set_id of held) {
							if (!registry.holds(connection_id, actor_id, set_id)) held.delete(set_id);
						}
					} finally {
						// a no-op once admitted; otherwise the hold leaves nothing in flight
						for (const p of pending) p.withdraw();
					}
				}
				return { set_ids: set_ids.filter((set_id) => held.has(set_id)) };
			}
		),
		rpc_action(presence_release_action_spec, (input, ctx) => {
			const set_ids = to_bounded_set_ids(input.set_ids, max);
			const connection_id = require_connection(
				ctx.connection_id,
				presence_release_action_spec.method
			);
			return {
				set_ids: set_ids.filter((set_id) =>
					registry.leave(connection_id, ctx.auth.actor.id, set_id)
				)
			};
		})
	];
};
