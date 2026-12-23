/**
 * The presence verbs over `PresenceRegistry` (`actions/presence_registry.ts`):
 * watch, unwatch, hold, and release, as actions a consumer mounts on a
 * WebSocket endpoint with its own authorizer. The TS twin of the Rust spine's
 * `fuz_actions::presence`.
 *
 * `create_presence_actions` returns the handlers over the specs of
 * `actions/presence_action_specs.ts`. Mount them on a `ws_endpoints` entry, never
 * an RPC endpoint: a handler reached without a connection answers
 * `method_not_found`.
 *
 * A set the authorizer denied is absent from the answer, never an error. So is
 * one an eviction, a withdrawal, or a release refused in flight, one already held
 * whose hold any of them ended meanwhile, and one whose cap refused a new actor.
 * The answer doesn't say which (the IDOR mask).
 *
 * The consumer queues its own evictions, withdrawals, and publishes from the
 * action that changes its data, to run after that change commits:
 * `queue_presence_evict`, `queue_presence_withdraw`, `queue_presence_publish`.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { Uuid } from '../primitive_schemas.ts';
import type { Db } from '../db/db.ts';
import { jsonrpc_errors, type ThrownJsonrpcError } from '../http/jsonrpc_errors.ts';
import {
	emit_after_commit,
	emit_revocation,
	is_post_commit_effects_sealed,
	type EmitAfterCommitContext
} from '../http/pending_effects.ts';
import { rpc_action, type ActionActorContext, type RpcAction } from './action_types.ts';
import {
	ERROR_PRESENCE_HOLD_LIMIT,
	ERROR_PRESENCE_WATCH_LIMIT,
	presence_hold_action_spec,
	presence_release_action_spec,
	presence_unwatch_action_spec,
	presence_watch_action_spec,
	type PresenceSetId
} from './presence_action_specs.ts';
import type {
	PresenceError,
	PresenceEvictTarget,
	PresenceFence,
	PresenceHoldAdmit,
	PresenceRegistry,
	PresenceWatchAdmit
} from './presence_registry.ts';
import type { EvictReason, RealtimeScope } from './realtime_scope.ts';
import { admit_in_place, request_cancelled, require_connection } from './hub_flow.ts';
import { to_admit_action_spec, type AdmitActionSpecsOptions } from './admit_action_spec.ts';

/** Which access an authorizer decides: a watch (the set's audience) or a hold (presence in it). */
export type PresenceAccess = 'watch' | 'hold';

/**
 * What `PresenceAuthorize` decides on: who asks, for which sets and access. It
 * is the caller's identity, never its authority (`PresenceAuthorize` says why).
 * The sets are in the batch's order, each once, and for a hold leave out those
 * the connection already holds as the actor.
 */
export interface PresenceAuthorizeInput {
	readonly actor_id: Uuid;
	readonly account_id: Uuid;
	readonly set_ids: ReadonlyArray<PresenceSetId>;
	readonly access: PresenceAccess;
}

/**
 * An authorizer's answer for one set.
 *
 * - `{allow: false}` leaves the set absent from the answer, as a missing set is.
 * - `{allow: true}` admits the watch or hold under `scope`. Without one, no
 *   eviction by scope ends it.
 * - `max_present` lowers the registry's cap for a hold that would make its actor
 *   present. A watch ignores it. `null` or omitted, the registry's cap holds. On
 *   a hold, any other value than a non-negative integer throws, even for an actor
 *   already present, and the batch admits none (`PresenceRegistry.admit_holds`).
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
 * **Read authority through `db`, never from the request.** The call runs between
 * the registry's reserve and admit, so an eviction landing while it reads still
 * reaches the batch. The dispatcher's role grants predate the reserve. `db` is
 * the pool-level client, outside any transaction, and the authorizer must only
 * read.
 *
 * It answers one verdict per set, in `input.set_ids`' order, `{allow: false}` for
 * a set it doesn't know. A list of another length is answered `internal_error`.
 * A throw fails the batch too: a `ThrownJsonrpcError` is answered with its own
 * code. Either way no set is admitted.
 *
 * A client's `cancel`, or its socket closing, doesn't interrupt the call. The
 * batch then admits nothing.
 */
export interface PresenceAuthorize {
	readonly authorize: (
		input: PresenceAuthorizeInput,
		db: Db
	) => Array<PresenceVerdict> | Promise<Array<PresenceVerdict>>;
}

export interface PresenceActionsDeps {
	/** The registry, over the connection registry of the WebSocket endpoint the verbs are mounted on. */
	readonly registry: PresenceRegistry;
	readonly authorize: PresenceAuthorize;
}

/**
 * Options for `create_presence_actions`: the credential types watch and hold
 * take (`AdmitActionSpecsOptions`), a cookie session only when omitted. Twin
 * of the Rust `PresenceSpecSetOptions`.
 */
export type PresenceActionsOptions = AdmitActionSpecsOptions;

/** What `queue_presence_evict` fences and evicts. */
export interface PresenceEviction {
	/**
	 * The sets to fence, in any order, repeats allowed: acquired sorted and
	 * deduped. Empty evicts unfenced, for a removal whose sets have no
	 * publishes to order.
	 */
	readonly fence: ReadonlyArray<PresenceSetId>;
	/** What to evict, in order. */
	readonly targets: ReadonlyArray<PresenceEvictTarget>;
	/** What the evicted hear. */
	readonly reason: EvictReason;
}

/**
 * The sets each request's queue holds fences of, keyed by its
 * `post_commit_effects` array, so a second fence of a set in one request
 * throws instead of waiting on itself.
 */
const fenced_by_request: WeakMap<
	Array<() => void | Promise<void>>,
	Set<PresenceSetId>
> = new WeakMap();

/**
 * What `queue_presence_evict` needs of the request: its post-commit queue and
 * its logger. `ActionContext` is one; a route handler passes its queues with
 * the logger it was given.
 */
export interface QueuePresenceEvictContext extends EmitAfterCommitContext {
	readonly log: Logger;
}

/**
 * Fence the publishes of each set of `eviction.fence`, then queue the eviction of
 * each target from `registry` (`PresenceRegistry.evict`) on `ctx`'s post-commit
 * queue, which releases the fences after it. This is how a consumer's action that
 * takes authority away (a member removed, a group deleted) ends the holds and
 * watches admitted on it. With no targets and no fences it queues nothing.
 *
 * Call it **last in the transaction**, after every database lock the action
 * takes, and **always await it, never `void` it**. It waits for each set's fence.
 * From then until the eviction has run, every publish to those sets waits, so a
 * write that commits after the removal never reaches the removed
 * (`actions/presence_registry.ts`, "The publish fence", has the lock-order
 * argument).
 *
 * The eviction runs once the request's transaction commits, and also when its
 * commit step fails, since that commit may have landed (`emit_revocation`). Any
 * other failure discards it and releases the fences.
 *
 * Unawaited, it can evict for a request that rolled back, and then only logs the
 * misuse on `ctx.log`.
 *
 * @throws Error when this request already holds a fence of one of the sets,
 *   before it fences or queues anything, since waiting on it would never end. A
 *   released fence doesn't count, so an inner transaction that rolled back can
 *   be retried
 * @mutates `ctx.post_commit_effects` - appends the eviction
 */
export const queue_presence_evict = async (
	ctx: QueuePresenceEvictContext,
	registry: PresenceRegistry,
	eviction: PresenceEviction
): Promise<void> => {
	const { targets, reason } = eviction;
	const set_ids = [...new Set(eviction.fence)].sort();
	if (targets.length === 0 && set_ids.length === 0) return;
	let fenced = fenced_by_request.get(ctx.post_commit_effects);
	if (!fenced) {
		fenced = new Set();
		fenced_by_request.set(ctx.post_commit_effects, fenced);
	}
	for (const set_id of set_ids) {
		if (fenced.has(set_id)) {
			throw new Error(
				`queue_presence_evict: this request already fences ${JSON.stringify(set_id)}; one fence per set per request`
			);
		}
	}
	for (const set_id of set_ids) fenced.add(set_id);
	const evicted = [...targets];
	const fences: Array<PresenceFence> = [];
	// a released fence leaves the request's record, so a rolled-back inner
	// transaction's fence doesn't refuse its retry
	const held = fenced;
	const release = (): void => {
		for (const fence of fences) {
			fence.release();
			held.delete(fence.set_id);
		}
	};
	for (const set_id of set_ids) fences.push(await registry.fence(set_id));
	// no await from here: the fences go straight into the revocation, unless
	// the request's handler ended while they were awaited (an unawaited call),
	// when nothing queued now would ever run: evict at once and release, never
	// throw, since nobody awaits this promise to catch it
	if (is_post_commit_effects_sealed(ctx.post_commit_effects)) {
		try {
			for (const target of evicted) registry.evict(target, reason);
		} catch (err) {
			ctx.log.error('queue_presence_evict: eviction failed after the request settled:', err);
		} finally {
			release();
		}
		ctx.log.error(
			'queue_presence_evict: the request settled before its fences were held; evicted at once — await it inside the transaction'
		);
		return;
	}
	emit_revocation(
		ctx,
		() => {
			try {
				for (const target of evicted) registry.evict(target, reason);
			} finally {
				// evict, then release: a publish waiting on a fence resumes after
				// this step and must find the evicted gone; a throwing evict still
				// releases
				release();
			}
		},
		release
	);
};

/**
 * Queue a withdrawal of `actor_id`'s holds of each of `set_ids` from `registry`
 * (`PresenceRegistry.withdraw`) on `ctx`'s post-commit queue. This is how a
 * consumer's action that takes back a hold the actor chose (a member hiding from
 * a roster) ends those holds while the actor's watches stay. With no sets it
 * queues nothing.
 *
 * It runs once the request's transaction commits, and also when its commit step
 * fails (`emit_revocation`). Any other failure drops it.
 *
 * @mutates `ctx.post_commit_effects` - appends the withdrawal
 */
export const queue_presence_withdraw = (
	ctx: EmitAfterCommitContext,
	registry: PresenceRegistry,
	actor_id: Uuid,
	set_ids: ReadonlyArray<PresenceSetId>
): void => {
	const withdrawn = [...set_ids];
	if (withdrawn.length === 0) return;
	emit_revocation(ctx, () => {
		for (const set_id of withdrawn) registry.withdraw(actor_id, set_id);
	});
};

/**
 * Queue a publish of `method` with `params` to the set `set_id` on `ctx`'s
 * post-commit queue (`PresenceRegistry.publish`, or `publish_to_actors` with an
 * `audience`).
 *
 * It runs once the request's transaction commits, after any removal that holds
 * the set's fence. A handler throw or a failed commit step drops it, since it
 * announces a write. A refused publish (a reserved method, params that don't
 * serialize) is only logged, since the write has committed.
 *
 * @param audience - the actors whose watches it reaches, or `null` for every watch
 * @param method - the notification's method, outside `PRESENCE_RESERVED_METHOD_PREFIXES`
 * @mutates `ctx.post_commit_effects` - appends the publish
 */
export const queue_presence_publish = (
	ctx: EmitAfterCommitContext,
	registry: PresenceRegistry,
	set_id: PresenceSetId,
	audience: ReadonlySet<Uuid> | null,
	method: string,
	params: Record<string, unknown>
): void => {
	emit_after_commit(ctx, async () => {
		await (audience
			? registry.publish_to_actors(set_id, audience, method, params)
			: registry.publish(set_id, method, params));
	});
};

/**
 * The error to throw for a registry refusal: a `conflict` with its
 * `ERROR_PRESENCE_*` reason, or `request_cancelled` when the connection closed.
 * Twin of the Rust `presence_error`.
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

/** `set_ids`, each once, in the order first named. */
const to_unique_presence_set_ids = (
	set_ids: ReadonlyArray<PresenceSetId>
): Array<PresenceSetId> => [...new Set(set_ids)];

/**
 * Build the presence verbs, in `all_presence_action_specs` order, for a WebSocket
 * endpoint's action list. Mount them beside `presence_notification_actions`
 * (`actions/presence_action_specs.ts`), so the surface lists what the registry
 * pushes.
 *
 * @throws Error when `options.admit_credential_types` is empty
 */
export const create_presence_actions = (
	deps: PresenceActionsDeps,
	options: PresenceActionsOptions = {}
): Array<RpcAction> => {
	const { registry, authorize } = deps;
	const { admit_credential_types } = options;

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
			to_admit_action_spec(presence_watch_action_spec, admit_credential_types),
			async (input, ctx) => {
				const set_ids = to_unique_presence_set_ids(input.set_ids);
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
					for (const p of pending) p.cancel();
				}
			}
		),
		rpc_action(presence_unwatch_action_spec, (input, ctx) => {
			const set_ids = to_unique_presence_set_ids(input.set_ids);
			const connection_id = require_connection(
				ctx.connection_id,
				presence_unwatch_action_spec.method
			);
			return { set_ids: set_ids.filter((set_id) => registry.unwatch(connection_id, set_id)) };
		}),
		rpc_action(
			to_admit_action_spec(presence_hold_action_spec, admit_credential_types),
			async (input, ctx) => {
				const set_ids = to_unique_presence_set_ids(input.set_ids);
				const connection_id = require_connection(
					ctx.connection_id,
					presence_hold_action_spec.method
				);
				const actor_id = ctx.auth.actor.id;
				// a set this connection holds already as the actor is answered held,
				// with no read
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
						// eviction, a withdrawal, or the connection's own release): answered
						// only while still held, so the answer never names a set already lost
						for (const set_id of held) {
							if (!registry.holds(connection_id, actor_id, set_id)) held.delete(set_id);
						}
					} finally {
						// a no-op once admitted; otherwise the hold leaves nothing in flight
						for (const p of pending) p.cancel();
					}
				}
				return { set_ids: set_ids.filter((set_id) => held.has(set_id)) };
			}
		),
		rpc_action(presence_release_action_spec, (input, ctx) => {
			const set_ids = to_unique_presence_set_ids(input.set_ids);
			const connection_id = require_connection(
				ctx.connection_id,
				presence_release_action_spec.method
			);
			return {
				set_ids: set_ids.filter((set_id) =>
					registry.release(connection_id, ctx.auth.actor.id, set_id)
				)
			};
		})
	];
};
