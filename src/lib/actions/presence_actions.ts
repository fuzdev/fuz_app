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
 * IDOR mask), never an error. A batch names at most `PRESENCE_SET_IDS_MAX` ids,
 * repeats included, its input schema's `max_length` (`invalid_params` past it,
 * with no reason), and each set once in its answer.
 *
 * ## The consumer's seams
 *
 * - **`PresenceAuthorize`** decides a batch with one read, for a watch or a
 *   hold (`PresenceAccess`): `{allow: true, scope, max_present}` carries the
 *   `RealtimeScope` the watch or hold is admitted under, for eviction, and for
 *   a hold an optional cap on actors present below the registry's. It gets the
 *   caller's ids and the database, never the request's role grants, and reads
 *   inside the reserve window, as `room_join`'s authorizer does.
 * - **Credentials** — `admit_credential_types` names the credential types of
 *   the two that admit, watch and hold: a cookie session only when omitted, so
 *   a leaked API token can't hear a set or show itself in one
 *   (`actions/admit_action_spec.ts`), `null` for any credential. Unwatch and
 *   release take any credential: they act only on what the connection's own
 *   watch or hold granted.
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
 *   step fails. It publishes after its own write commits, queued with
 *   `queue_presence_publish` (`PresenceRegistry.publish`, `publish_to_actors`).
 * - **The publish fence.** A removal awaits `queue_presence_evict` last in its
 *   transaction, naming the sets to fence: it acquires their fences and hands
 *   them to the revocation that evicts and then releases them, so no publish
 *   of a write committed after it reaches the removed. One fence per set per
 *   request (a repeat throws); neither lock is reentrant. The rule and the
 *   lock-order argument are `actions/presence_registry.ts`' "The publish
 *   fence".
 *
 * ## A batch, step by step
 *
 * The dispatcher's account charge and input parse (the bound included);
 * dedupe; for a hold, the sets already held set aside; the registry's reserve
 * (the batch is now reachable by evictions); the authorizer's one read; then
 * the request's own signal — a client `cancel`, or its socket closing, answers
 * `request_cancelled` — and the registry's admit. A batch whose socket closes
 * mid-authorizer keeps running here, unlike the Rust one, whose request future
 * is dropped; its admit refuses (`connection_closed`, answered
 * `request_cancelled`), so it admits nothing either way.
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
 * take (`AdmitActionSpecsOptions`), a cookie session only when omitted. Twin
 * of the Rust `PresenceSpecSetOptions`.
 */
export type PresenceActionsOptions = AdmitActionSpecsOptions;

/**
 * What `queue_presence_evict` does: the sets whose publish fences it holds from
 * now until its eviction has run, and what it evicts. Twin of the Rust
 * `fuz_actions::presence::PresenceEviction`.
 */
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
 * throws instead of waiting on itself; a fence leaves it when released.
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
 * Fence each set of `eviction.fence`, then queue the eviction of each of its
 * targets from `registry` (`PresenceRegistry.evict`), then the release of the
 * fences, as one revocation on `ctx`'s post-commit queue: it runs once the
 * request's transaction commits, and also when its commit step fails, since
 * that commit may have landed; a handler throw discards it and releases the
 * fences unevicted. How a consumer's action that takes authority away — a
 * member removed, a group deleted — ends the holds and watches admitted on it.
 * Twin of the Rust `fuz_actions::presence::queue_presence_evict`.
 *
 * Call it **last in the transaction**, after every database lock the action
 * takes, and **always await it, never `void` it**: it waits for each set's fence in set-id order, and
 * from then until the eviction has run every publish to those sets waits, so
 * a write that commits after the removal never reaches the removed
 * (`actions/presence_registry.ts`, "The publish fence", holds the lock-order
 * argument). The last fence and the revocation's queueing are one step, so
 * nothing the handler does after can strand a fence. With no targets and no
 * fences it queues nothing.
 *
 * @param ctx - the request's context, carrying its `post_commit_effects` and `log`
 * @param registry - the registry to fence and evict from
 * @param eviction - the sets to fence, what to evict, and why
 * An unawaited call whose request's handler ended before its fences were held
 * (`is_post_commit_effects_sealed`) can queue nothing that would run: it
 * evicts at once, releases the fences, and logs the misuse on `ctx.log`,
 * without throwing, since nothing awaits it to catch a rejection.
 *
 * @throws Error when this request already holds a fence of one of the sets:
 *   one fence per set per request, since neither lock is reentrant (a fence
 *   released, by its revocation or a rolled-back transaction's discard,
 *   leaves the record)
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
 * Queue a withdrawal of `actor_id`'s holds of each of `set_ids` from
 * `registry` (`PresenceRegistry.withdraw`), as one revocation on `ctx`'s
 * post-commit queue: it runs once the request's transaction commits, and also
 * when its commit step fails, as `queue_presence_evict` does; a handler throw
 * drops it. How a consumer's action that takes back a hold the actor chose — a
 * member hiding from a roster — ends those holds while the actor's watches
 * stay. With no sets it queues nothing. Twin of the Rust
 * `fuz_actions::presence::queue_presence_withdraw`.
 *
 * @param ctx - the request's context, carrying its `post_commit_effects`
 * @param registry - the registry to withdraw from
 * @param actor_id - the actor whose holds end
 * @param set_ids - the sets they end in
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
 * post-commit queue: `PresenceRegistry.publish`, or `publish_to_actors`
 * narrowed to `audience` when given. It runs once the request's transaction
 * commits, behind the set's publish fence, so it waits out a removal in
 * flight; a handler throw, or a commit step that fails, drops it, since it
 * announces a write. A refused publish (a reserved method, params that don't
 * serialize: a build defect) is logged by the flush, since the write it
 * announces has committed. Twin of the Rust
 * `fuz_actions::presence::queue_presence_publish`.
 *
 * @param ctx - the request's context, carrying its `post_commit_effects`
 * @param registry - the registry to publish through
 * @param set_id - the set to publish to
 * @param audience - the actors whose watches it reaches, or `null` for every watch
 * @param method - the notification's method, outside `PRESENCE_RESERVED_METHOD_PREFIXES`
 * @param params - the notification's params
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
 * `set_ids`, each once in the order first named — the input schema bounds them
 * first (`PRESENCE_SET_IDS_MAX`).
 *
 * @returns the sets
 */
const to_unique_presence_set_ids = (
	set_ids: ReadonlyArray<PresenceSetId>
): Array<PresenceSetId> => [...new Set(set_ids)];

/**
 * Build the presence verbs (module doc), ready for a WebSocket endpoint's
 * action list — beside `presence_notification_actions`
 * (`actions/presence_action_specs.ts`) for the surface to list what the
 * registry pushes.
 *
 * @param deps - the registry and the authorizer
 * @param options - the credential types watch and hold take, a session only
 *   when omitted
 * @returns the actions, in `all_presence_action_specs` order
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
