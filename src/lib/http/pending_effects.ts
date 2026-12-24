/**
 * Two-queue side-effect machinery for request handlers.
 *
 * `RouteContext` (HTTP routes) and `ActionContext` (RPC and WS actions) carry
 * both queues, which differ in when the work runs and what a throw does to it:
 *
 * - `pending_effects: Array<Promise<void>>` is **eager**: "wait for this work
 *   that's already started". It holds pool writes in flight outside the
 *   request's transaction (failure audit rows, api-token usage tracking), so
 *   they **survive** a rollback. The promise is pushed so that shutdown, and a
 *   test with `await_pending_effects: true`, can wait for it.
 * - `post_commit_effects: Array<() => void | Promise<void>>` is **deferred**:
 *   "run this after the handler returns". It holds work that must not announce
 *   uncommitted state: WS sends, a success audit row's listener fan-out, a
 *   revocation's connection closes. Queue through `emit_after_commit`, or
 *   `emit_revocation` for a revocation.
 *
 * Every transport runs both through `flush_request_effects` once the handler,
 * and the transaction wrapping it, is over.
 *
 * **Discard on a failure.** The dispatch drops the deferred effects when the
 * handler throws or its wrapping transaction rolls back, which a route's returned
 * `route_fail` does too (`dispatch_with_post_commit_rollback`). Revocations are
 * kept when it was the commit step that failed, since that commit may have
 * landed. A handler that opens its own transaction (a `transaction: false` route)
 * runs it through `transaction_with_post_commit_rollback`.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { is_transaction_commit_error, type Db } from '../db/db.ts';

/** Context passed to `on_effect_error` when an eager pending effect rejects. */
export interface EffectErrorContext {
	/** The transport whose request spawned the effect. */
	transport: 'http' | 'ws';
	/** HTTP method of the request, or the JSON-RPC method of the WS frame. */
	method: string;
	/** URL path of the request, or the mount path of the WS endpoint. */
	path: string;
}

/**
 * The deferred queue, all that `emit_after_commit` needs of a request.
 * `RouteContext` and `ActionContext` satisfy it.
 */
export interface EmitAfterCommitContext {
	post_commit_effects: Array<() => void | Promise<void>>;
}

/**
 * Defer a side effect until after the handler's transaction commits.
 *
 * The flush runs `fn` after the handler has returned and any wrapping transaction
 * has committed, and logs a throw or a rejection. `fn` is dropped unrun when:
 *
 * - the handler throws, even after a transaction of its own committed
 * - the wrapping transaction rolls back or its commit step fails. A route's
 *   returned `route_fail` rolls it back; with `transaction: false` there is none,
 *   and `fn` runs
 * - it was queued inside a `transaction_with_post_commit_rollback` that fails
 *
 * A write that must land even when the handler fails (a failure audit row)
 * belongs on the eager `pending_effects` queue instead.
 *
 * Never schedule the work with `Promise.resolve().then(fn)`: that microtask runs
 * before the wrapping `COMMIT` resumes, and announces state that may roll back.
 *
 * @param fn - an effect it queues in turn runs only if queued before `fn`'s
 *   first `await`; a later one never runs, with no error
 * @mutates `ctx.post_commit_effects` - appends `fn`
 */
export const emit_after_commit = (
	ctx: EmitAfterCommitContext,
	fn: () => void | Promise<void>
): void => {
	ctx.post_commit_effects.push(fn);
};

/** The thunks queued by `emit_revocation` — the ones a failed commit step keeps. */
const revocations: WeakSet<() => void | Promise<void>> = new WeakSet();

/** The queues `seal_post_commit_effects` sealed. */
const sealed: WeakSet<ReadonlyArray<() => void | Promise<void>>> = new WeakSet();

/**
 * Seal a request's deferred queue (`is_post_commit_effects_sealed`).
 * `flush_post_commit_effects` calls it before running anything; a transport
 * that skips the flush for an empty queue calls it in the flush's place.
 *
 * @mutates the module's sealed set - adds `post_commit_effects`
 */
export const seal_post_commit_effects = (
	post_commit_effects: ReadonlyArray<() => void | Promise<void>>
): void => {
	sealed.add(post_commit_effects);
};

/**
 * Whether `post_commit_effects` is sealed: its request's handler is over, so
 * what is queued now may never run, and a fence acquired now could outlive the
 * flush. Its flush has started or was skipped as empty, or its dispatch threw
 * and kept nothing the handler queued. `queue_presence_evict` checks it once
 * its fences are held, for an unawaited call that outlived its request.
 */
export const is_post_commit_effects_sealed = (
	post_commit_effects: ReadonlyArray<() => void | Promise<void>>
): boolean => sealed.has(post_commit_effects);

/** The `on_discard` of each revocation queued with one (`emit_revocation`). */
const discards: WeakMap<() => void | Promise<void>, () => void> = new WeakMap();

/**
 * Defer a revocation until after the handler's transaction commits —
 * `emit_after_commit` for the effects that also run when the commit step
 * itself fails (`TransactionCommitError`).
 *
 * A commit whose outcome is unknown may have landed the revocation, and whatever
 * holds the revoked authority in memory never rechecks it: a connection open on
 * a revoked credential, a room seat or watch admitted under a removed
 * membership. Running for a commit that didn't land only drops what reconnects
 * or rejoins on authority still good. Never queue an announcement here: a
 * broadcast must not tell of rows that may not exist.
 *
 * Any other failure drops it, as `emit_after_commit` says. So in a
 * `transaction: false` handler, revoke directly once the commit has landed or
 * its commit step has failed (`close_connections_after_commit` for a close): a
 * later throw would drop the queued revocation of a change that landed.
 *
 * `queue_connection_close`, `queue_room_evict`, `queue_presence_evict`, and
 * `queue_presence_withdraw` queue through this; call one of them for what it
 * covers. Twin of the Rust `PostCommitEffects::push_revocation`, which needs no
 * `on_discard`, since a dropped revocation's captures drop with it.
 *
 * @param fn - the revocation, sync so that the flush runs it to the end
 * @param on_discard - run in `fn`'s place when the revocation is dropped unrun,
 *   to release what `fn` would have released (`queue_presence_evict`'s fences)
 * @mutates `ctx.post_commit_effects` - appends `fn`
 */
export const emit_revocation = (
	ctx: EmitAfterCommitContext,
	fn: () => void,
	on_discard?: () => void
): void => {
	revocations.add(fn);
	if (on_discard) discards.set(fn, on_discard);
	ctx.post_commit_effects.push(fn);
};

export interface DispatchWithPostCommitRollbackOptions {
	/**
	 * Warned when a failed commit step keeps the revocations. A throwing
	 * `on_discard` logs an error.
	 */
	log: Logger;
	/** The method or route the dispatch runs, named in the warning. */
	label: string;
}

/**
 * Run a handler dispatch (the handler plus its wrapping `db.transaction`),
 * dropping the `post_commit_effects` it queued if it throws. A thrown handler
 * rolls back its transaction, so those effects would announce state that never
 * committed. The error is rethrown unchanged.
 *
 * - On a throw the queue is truncated to its depth before the dispatch, so
 *   entries queued earlier stay.
 * - When the throw is a `TransactionCommitError` (the callback returned and the
 *   commit itself failed, refused or unanswered), the revocations the dispatch
 *   queued (`emit_revocation`) stay for the flush, with a warning.
 * - Each revocation dropped has its `on_discard` run.
 * - The eager `pending_effects` queue is never touched.
 *
 * With no wrapping transaction the rule is the same: effects run when the
 * dispatch returns, and a throw drops them, whatever had already committed.
 *
 * The Rust `fuz_actions` spine holds the same contract.
 *
 * @param post_commit_effects - the deferred queue, or `undefined` where the
 *   app server's effects middleware isn't mounted, which leaves nothing to drop
 * @param dispatch - invokes the handler (and any wrapping transaction)
 * @param options - without it, neither the warning nor a throwing `on_discard` is logged
 * @mutates `post_commit_effects` - truncated to its pre-dispatch depth on
 *   throw, keeping only the revocations when the commit step failed
 */
export const dispatch_with_post_commit_rollback = <T>(
	post_commit_effects: Array<() => void | Promise<void>> | undefined,
	dispatch: () => T | Promise<T>,
	options?: DispatchWithPostCommitRollbackOptions
): Promise<Awaited<T>> => rollback_on_throw(post_commit_effects, dispatch, options, true);

/**
 * `dispatch_with_post_commit_rollback`'s body. `seal` seals the queue once a
 * throw leaves none of the dispatch's own effects to run, which only the
 * request's own dispatch asks for, never a handler's inner transaction, after
 * which the request goes on.
 */
const rollback_on_throw = async <T>(
	post_commit_effects: Array<() => void | Promise<void>> | undefined,
	dispatch: () => T | Promise<T>,
	options: DispatchWithPostCommitRollbackOptions | undefined,
	seal: boolean
): Promise<Awaited<T>> => {
	const depth = post_commit_effects?.length ?? 0;
	try {
		return await dispatch();
	} catch (err) {
		if (post_commit_effects) {
			const queued = post_commit_effects.slice(depth);
			const keep = is_transaction_commit_error(err);
			const kept = keep ? queued.filter((fn) => revocations.has(fn)) : [];
			post_commit_effects.length = depth;
			if (kept.length > 0) {
				post_commit_effects.push(...kept);
				options?.log.warn(`commit failed: running the revocations anyway: ${options.label}`);
			}
			// a discarded revocation releases what it held (a publish fence)
			for (const fn of queued) {
				if (keep && revocations.has(fn)) continue;
				const discard = discards.get(fn);
				if (!discard) continue;
				try {
					discard();
				} catch (discard_err) {
					options?.log.error('revocation discard failed:', discard_err);
				}
			}
			// the request is over and nothing it queued is left to run: whatever
			// arrives after (an unawaited fence) must not wait on a flush that
			// already happened or never will
			if (seal && kept.length === 0) seal_post_commit_effects(post_commit_effects);
		}
		throw err;
	}
};

/**
 * A request's `db` and its two side-effect queues — what a handler that opens
 * its own transaction hands `transaction_with_post_commit_rollback`.
 * `RouteContext` and `ActionContext` satisfy it. That transaction's callback gets
 * one too, with `db` the transaction and no `before_commit`, and either can be
 * passed to `AuditEmitter.emit`.
 */
export interface RequestEffectsContext extends EmitAfterCommitContext {
	db: Db;
	pending_effects: Array<Promise<void>>;
	/**
	 * Run last before the commit of a transaction the handler opens on `db`
	 * (`RouteContext.before_commit`: the guards' role snapshot reconfirm); a
	 * throw rolls it back. Absent or `null` for none.
	 */
	before_commit?: ((db: Db) => Promise<void>) | null;
}

/**
 * Run `fn` in a transaction a handler opens on its own `db` (a route with
 * `transaction: false`, which keeps its rate-limit waits and Argon2 work off a
 * connection), dropping the `post_commit_effects` `fn` queued when that
 * transaction rolls back.
 *
 * `dispatch_with_post_commit_rollback` drops them only when the handler
 * throws. A handler that catches its transaction's failure and answers a
 * refusal (signup's classified conflicts) would otherwise announce writes that
 * rolled back. Its rule applies here to this transaction alone, and the error is
 * rethrown unchanged.
 *
 * After a failed commit step the revocations stay queued, with no warning from
 * here. Let that error propagate as it is: wrapped in another, it makes the
 * dispatch drop them.
 *
 * `ctx.before_commit` runs after `fn` returns, whatever it returned: a `fn` that
 * answers a refusal by returning it, not throwing, still commits.
 *
 * @param ctx - the request's `db` and queues; `ctx.db` must not already be a transaction
 * @param fn - the transaction's work, given the transaction as `db` and `ctx`'s
 *   two queues, and nothing else of `ctx`
 * @returns what `fn` returns, once the transaction has committed
 * @mutates `ctx.post_commit_effects` - truncated to its pre-transaction depth on
 *   a throw, keeping only the revocations when the commit step failed
 */
export const transaction_with_post_commit_rollback = <T>(
	ctx: RequestEffectsContext,
	fn: (tx_ctx: RequestEffectsContext) => Promise<T>
): Promise<Awaited<T>> =>
	rollback_on_throw(
		ctx.post_commit_effects,
		() =>
			ctx.db.transaction(async (tx) => {
				const result = await fn({
					db: tx,
					pending_effects: ctx.pending_effects,
					post_commit_effects: ctx.post_commit_effects
				});
				if (ctx.before_commit) await ctx.before_commit(tx);
				return result;
			}),
		undefined,
		false
	);

/**
 * Wait for every promise in an eager `pending_effects` queue to settle. Each
 * rejection is logged and passed to `on_rejection`. Never rejects.
 */
export const flush_pending_effects = async (
	effects: ReadonlyArray<Promise<void>>,
	log: Logger,
	on_rejection?: (reason: unknown) => void
): Promise<void> => {
	if (effects.length === 0) return;
	const results = await Promise.allSettled(effects);
	for (const result of results) {
		if (result.status === 'rejected') {
			log.error('pending effect rejected:', result.reason);
			if (on_rejection) {
				// a throwing callback must not make the flush reject — the WS frame
				// flush runs in a `finally` its adapter does not await
				try {
					on_rejection(result.reason);
				} catch (err) {
					log.error('on_effect_error threw:', err);
				}
			}
		}
	}
};

/**
 * Run each thunk of a `post_commit_effects` queue, in queue order, and wait for
 * all to finish. An async thunk isn't awaited before the next starts. A throw or
 * a rejection is logged and stops no sibling. Never rejects.
 *
 * Seals the queue first (`is_post_commit_effects_sealed`).
 */
export const flush_post_commit_effects = async (
	effects: ReadonlyArray<() => void | Promise<void>>,
	log: Logger
): Promise<void> => {
	// sealed before anything runs: a fence acquired for this request from now
	// on would outlive this flush
	seal_post_commit_effects(effects);
	const promises: Array<Promise<void>> = [];
	for (const fn of effects) {
		try {
			const result = fn();
			if (result instanceof Promise) {
				promises.push(
					result.catch((err) => {
						log.error('post-commit side effect failed:', err);
					})
				);
			}
		} catch (err) {
			log.error('post-commit side effect failed:', err);
		}
	}
	if (promises.length) await Promise.allSettled(promises);
};

/**
 * Drain both queues of one request or WS frame — the single flush every
 * transport runs after its handler returns.
 *
 * The deferred thunks are invoked before the eager writes are awaited, so a
 * revocation's connection close never sits behind a slow audit INSERT; a thunk
 * that needs a write awaits it itself. This flush never sees an eager write a
 * thunk pushes after its first `await`, so a rejection the thunk doesn't handle
 * is unhandled.
 *
 * Hand the returned promise to the request's `AcceptedRequest.finish`, awaited or
 * not, so `AppServer.close` waits for it. Never rejects.
 *
 * @param log - receives every rejection and thunk failure
 * @param on_rejection - called with each eager rejection's reason (the server's
 *   `on_effect_error`), never with a thunk's failure
 */
export const flush_request_effects = async (
	pending_effects: ReadonlyArray<Promise<void>>,
	post_commit_effects: ReadonlyArray<() => void | Promise<void>>,
	log: Logger,
	on_rejection?: (reason: unknown) => void
): Promise<void> => {
	// deferred first — invoked before the eager writes are awaited
	const deferred = flush_post_commit_effects(post_commit_effects, log);
	await flush_pending_effects(pending_effects, log, on_rejection);
	await deferred;
};

/**
 * Every request the server accepted — an HTTP request, a WS message accepted
 * for dispatch — held from acceptance until its handler has returned and its
 * effect flush has settled, so `AppServer.close` can wait for both before the
 * database closes. A WebSocket's open is held the same way, with no flush:
 * from before its pending registration until its admission re-read,
 * `on_socket_open`, and the start of its queued frames' dispatch are done
 * (`actions/ws_socket_session.ts`). One tracker per backend
 * (`AppDeps.request_tracker`), shared by every transport, so a request is
 * held the same way whichever transport accepted it. Its `drain_inflight` /
 * `inflight_count` match `AuditEmitter`'s, the other set the shutdown drain
 * waits on.
 *
 * The Rust spine drains a WebSocket differently at shutdown. A message's handler still
 * running before its first commit is dropped and rolls back, where here it runs to
 * completion and its reply is refused. It also waits for each socket's close to be
 * written, where here the hold ends once the open is done.
 */
export interface RequestTracker {
	/**
	 * Hold a request from the moment it is accepted, before its handler runs.
	 * Call before any work that can throw, and end it with
	 * `AcceptedRequest.finish` on every path. Answers `null` once the tracker
	 * is closed: the request is refused, never run.
	 *
	 * @mutates the tracker - adds the request, removed once it finishes and its flush settles
	 */
	accept: () => AcceptedRequest | null;
	/**
	 * Refuse every later `accept`, so nothing new starts against a database
	 * about to close. Requests already held are kept and still drained.
	 * Idempotent.
	 */
	close: () => void;
	/**
	 * Wait until no request is held — handler or flush — not for a snapshot:
	 * a request accepted while waiting is awaited too. Never rejects.
	 *
	 * Never call it from inside a request: the caller is held, so it waits on
	 * itself forever. A handler awaits `drain_flushes` instead.
	 */
	drain_inflight: () => Promise<void>;
	/** How many requests are held: a handler still running, or a flush. */
	inflight_count: () => number;
	/**
	 * Wait until no flush is running — not for a snapshot, and never for a
	 * handler still running. Never rejects. The one drain a handler may await,
	 * since its own flush starts only after it returns. An effect may not: it
	 * runs in that flush, and can wait on itself forever.
	 */
	drain_flushes: () => Promise<void>;
	/** How many flushes are running — of requests whose handler has returned. */
	flush_count: () => number;
}

/** A request `RequestTracker.accept` holds. */
export interface AcceptedRequest {
	/**
	 * End the request once its handler has returned: it is released when
	 * `flush` settles, at once with no flush. `flush` must never reject —
	 * `flush_request_effects` doesn't. A second call does nothing.
	 */
	finish: (flush: Promise<void> | null) => void;
}

/** Create an empty, open `RequestTracker`. */
export const create_request_tracker = (): RequestTracker => {
	const requests: Set<Promise<void>> = new Set();
	const flushes: Set<Promise<void>> = new Set();
	// removed on either outcome, so a flush that rejects despite the contract
	// can't wedge shutdown or surface as an unhandled rejection
	const hold = (set: Set<Promise<void>>, promise: Promise<void>): void => {
		set.add(promise);
		const remove = (): void => {
			set.delete(promise);
		};
		void promise.then(remove, remove);
	};
	// the removal reaction is registered first, so a settled promise is gone
	// from its set by the time a pass resumes
	const drain = async (set: Set<Promise<void>>): Promise<void> => {
		while (set.size > 0) await Promise.allSettled(set);
	};
	let closed = false;
	return {
		accept: () => {
			if (closed) return null;
			let release!: () => void;
			hold(
				requests,
				new Promise<void>((resolve) => {
					release = resolve;
				})
			);
			let finished = false;
			return {
				finish: (flush) => {
					if (finished) return;
					finished = true;
					if (!flush) {
						release();
						return;
					}
					hold(flushes, flush);
					void flush.then(release, release);
				}
			};
		},
		close: () => {
			closed = true;
		},
		drain_inflight: () => drain(requests),
		inflight_count: () => requests.size,
		drain_flushes: () => drain(flushes),
		flush_count: () => flushes.size
	};
};

/**
 * A view of `parent` with its own `close`: `accept` refuses once the view is
 * closed and otherwise holds the request on `parent`; the drains and counts
 * are `parent`'s, so they cover every server on the backend, not only the
 * requests this view accepted. One server's admission over its backend's tracker —
 * `AppServer.close` closes its view, so the backend's tracker stays open for
 * a server assembled on it later.
 */
export const create_request_tracker_view = (parent: RequestTracker): RequestTracker => {
	let closed = false;
	return {
		accept: () => (closed ? null : parent.accept()),
		close: () => {
			closed = true;
		},
		drain_inflight: () => parent.drain_inflight(),
		inflight_count: () => parent.inflight_count(),
		drain_flushes: () => parent.drain_flushes(),
		flush_count: () => parent.flush_count()
	};
};
