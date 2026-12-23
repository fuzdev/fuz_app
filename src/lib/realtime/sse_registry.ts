/**
 * A registry of open SSE streams: broadcasts by channel, closes by identity, and a cap on
 * the streams of one identity.
 *
 * A stream carries two kinds of identity, since the cap and the close want different ones.
 * `scope` is a single, capped identity, the narrowest the stream belongs to (the session
 * hash on the audit stream, so the cap is tabs per session). `groups` are any number of
 * uncapped ones (the account id). A close matches either, and a revoked role's close also
 * needs the role among the stream's `required_roles`.
 *
 * @module
 */

import { Logger } from '@fuzdev/fuz_util/log.ts';

import type { SseStream } from './sse.ts';

/** A registry entry, pending or admitted. */
interface SubscriberEntry<T> {
	/** `null` while the entry is pending admission, so there is nothing to deliver to. */
	stream: SseStream<T> | null;
	/** Channels this subscriber listens to. `null` means all channels. */
	channels: Set<string> | null;
	/** Primary (capped) identity. `null` when none. */
	scope: string | null;
	/** Grouping identities for `close_by_identity`. `null` when none. */
	groups: Set<string> | null;
	/** The roles the stream's route was gated on, for `close_by_role`. Empty when ungated. */
	required_roles: ReadonlyArray<string>;
}

const matches_identity = <T>(subscriber: SubscriberEntry<T>, identity: string): boolean =>
	subscriber.scope === identity || !!subscriber.groups?.has(identity);

export interface SseRegistryOptions {
	/**
	 * Max admitted subscribers sharing a single `scope`, or `null` for no cap. Admitting one
	 * past it first closes the scope's oldest. An evicted `EventSource` reconnects on its
	 * own, so a client with more tabs than the cap can evict them in turn. `groups` are
	 * never capped.
	 *
	 * @default null
	 */
	max_per_scope?: number | null;
	/**
	 * Logs a stream whose `close` throws while the cap evicts it. The admission that evicted
	 * it goes on. `null` silences it.
	 *
	 * @default an `[sse]` logger
	 */
	log?: Logger | null;
}

export interface SubscribeOptions {
	/** Channels to subscribe to. Empty/absent = all channels. */
	channels?: ReadonlyArray<string>;
	/**
	 * Primary (capped) identity, such as the session hash. Subject to `max_per_scope` and
	 * matched by `close_by_identity`.
	 */
	scope?: string;
	/**
	 * Grouping identities, such as the account id. Matched by `close_by_identity`, and
	 * not subject to the cap.
	 */
	groups?: ReadonlyArray<string>;
	/**
	 * The roles the route was gated on (any-of). Matched by `close_by_role`, so a
	 * role-gated route that leaves them out keeps its streams open when the role is revoked.
	 */
	required_roles?: ReadonlyArray<string>;
}

/**
 * A registration awaiting admission: what `SseRegistry.subscribe_pending` returns and
 * `SseRegistry.admit` takes.
 */
export interface PendingSubscription {
	/**
	 * Remove the registration, pending or admitted, without closing its stream. Idempotent.
	 * Call it on every path that doesn't admit the subscription, and register it with an
	 * admitted stream's `on_close`.
	 */
	unsubscribe: () => void;
}

/**
 * A registry of open SSE streams, broadcast to by channel and closed by identity.
 *
 * A stream that closes on its own stays registered, and counted, until it is
 * unsubscribed. Register the unsubscribe with the stream's `on_close`, as the examples
 * do. A stream the registry closes is removed.
 *
 * ## Two-phase registration
 *
 * A stream is authorized once, at open, so a revocation has to be able to
 * reach it from the moment its credential is read. A route's gates run before
 * the stream exists, and each revocation closes only the streams *registered*
 * under what it revoked. Registering after the gates leaves a window in which
 * a revocation closes nothing and the stream then opens on a dead session, or
 * under a role its actor no longer holds.
 *
 * So a route that authenticated a revocable credential registers in two phases.
 * `subscribe_pending` registers the subscription **un-admitted**, where
 * `close_by_identity` and `close_by_role` already reach it. The route then re-reads the
 * credential and the role, and `admit` attaches the stream, or refuses when a revocation
 * closed the registration in between.
 *
 * ## Shutdown
 *
 * `close_all` closes every stream, pending or admitted, and leaves the registry
 * **closing** for good: every later registration is born closed. A stream still opening
 * when the server shuts down therefore ends rather than outliving it.
 *
 * The twin of the Rust spine's `SseRegistry` (`fuz_realtime/src/sse.rs`).
 *
 * @example
 * ```ts
 * const registry = new SseRegistry<SseNotification>();
 *
 * // subscriber connects (from SSE endpoint)
 * stream.on_close(registry.subscribe(stream, {channels: ['runs']}));
 *
 * // when a run changes
 * registry.broadcast('runs', {method: 'run_created', params: {run}});
 * ```
 *
 * @example
 * ```ts
 * // two-phase, for a route behind a revocable credential:
 * // scope = session hash (capped), groups = [account id] (close-only)
 * const pending = registry.subscribe_pending({
 *   scope: session_hash,
 *   groups: [account_id],
 *   required_roles: ['admin'] // what the route is gated on, `[]` for none
 * });
 * // a throw before `admit` must call `pending.unsubscribe()` too
 * if (!(await credential_and_role_are_still_live())) {
 *   pending.unsubscribe();
 *   return route_fail(REST_AUTHENTICATION_REQUIRED);
 * }
 * const stream = route.open_sse();
 * // first: if the client's leaving already closed the stream, the listener runs at
 * // once, and `admit` then refuses the removed registration
 * stream.on_close(pending.unsubscribe);
 * if (!registry.admit(pending, stream)) {
 *   stream.close(); // the body is the connect comment alone
 * } else {
 *   // expiry writes nothing a revocation closes on: end at the credential's deadline
 *   stream.on_close(
 *     schedule_credential_deadline(route.credential?.credential_deadline ?? null, () =>
 *       stream.close()
 *     )
 *   );
 * }
 * return route_sse(stream);
 *
 * // elsewhere, once a revocation has committed: the account's streams, or one session's
 * registry.close_by_identity(account_id);
 * registry.close_by_identity(session_hash);
 * ```
 */
export class SseRegistry<T> {
	// insertion order is registration order — the cap's "oldest"
	readonly #subscribers: Set<SubscriberEntry<T>> = new Set();
	// each pending handle's entry; keyed per registry, so a handle from
	// another registry names nothing here
	readonly #pending: WeakMap<PendingSubscription, SubscriberEntry<T>> = new WeakMap();
	readonly #max_per_scope: number | null;
	readonly #log: Logger | null;
	// set once by `close_all`, never cleared — every later registration is born
	// closed (class doc, "Shutdown")
	#closing = false;

	/** @throws Error when `max_per_scope` is neither `null` nor a positive integer */
	constructor(options?: SseRegistryOptions) {
		const max = options?.max_per_scope ?? null;
		if (max !== null && (!Number.isInteger(max) || max < 1)) {
			throw new Error(`SseRegistry: max_per_scope must be a positive integer or null, got ${max}`);
		}
		this.#max_per_scope = max;
		this.#log = options?.log === undefined ? new Logger('[sse]') : options.log;
	}

	/** Number of **admitted** subscribers. `pending_count` counts the rest. */
	get count(): number {
		let count = 0;
		for (const subscriber of this.#subscribers) {
			if (subscriber.stream !== null) count++;
		}
		return count;
	}

	/** Number of registrations awaiting admission. */
	get pending_count(): number {
		let count = 0;
		for (const subscriber of this.#subscribers) {
			if (subscriber.stream === null) count++;
		}
		return count;
	}

	/**
	 * Whether `close_all` has run, so every registration from now on is born closed (class
	 * doc, "Shutdown"). A route can skip its re-reads for a registration `admit` will
	 * refuse anyway.
	 */
	get closing(): boolean {
		return this.#closing;
	}

	/**
	 * Add a subscriber, admitted at once.
	 *
	 * **Not for a route that authenticated a revocable credential**: a revocation landing
	 * between that route's gates and this call closes nothing, and the stream would open on
	 * a dead credential (class doc, "Two-phase registration").
	 *
	 * `stream` is closed at once, and nothing stays registered, once the registry is closing
	 * or when a close listener of an evicted stream closes the registration.
	 *
	 * @returns a function that removes the subscriber without closing its stream
	 * @mutates this - closes the scope's oldest subscribers when `max_per_scope` is reached
	 */
	subscribe(stream: SseStream<T>, options?: SubscribeOptions): () => void {
		const pending = this.subscribe_pending({
			...options,
			required_roles: options?.required_roles ?? []
		});
		if (!this.admit(pending, stream)) stream.close();
		return pending.unsubscribe;
	}

	/**
	 * Register a subscription **un-admitted**, the first phase of the two (class doc).
	 *
	 * `close_by_identity` and `close_by_role` reach it at once. Until `admit` it receives no
	 * broadcast, is not counted, and evicts nothing. A caller that then refuses the request
	 * calls the returned handle's `unsubscribe`.
	 *
	 * Once the registry is closing nothing is registered, and `admit` refuses the handle.
	 *
	 * @param options - `required_roles` has to be stated here, empty for a route no role
	 *   gates, since a revoked role closes only the streams that list it
	 */
	subscribe_pending(
		options: SubscribeOptions & { required_roles: ReadonlyArray<string> }
	): PendingSubscription {
		const subscriber = this.#create_entry(options);
		if (!this.#closing) this.#subscribers.add(subscriber);
		const pending: PendingSubscription = {
			unsubscribe: () => {
				this.#subscribers.delete(subscriber);
			}
		};
		this.#pending.set(pending, subscriber);
		return pending;
	}

	/**
	 * Admit a pending subscription, attaching the stream it delivers to: the second phase
	 * (class doc).
	 *
	 * Refused, evicting nothing, when this registry doesn't hold the registration, such as
	 * one a revocation closed, or when it was admitted already. Refused after the eviction
	 * when a close listener of an evicted stream closed the registration.
	 *
	 * @returns `false` when refused, and the caller then closes `stream`
	 * @mutates this - closes the scope's oldest subscribers when `max_per_scope` is reached
	 */
	admit(pending: PendingSubscription, stream: SseStream<T>): boolean {
		const subscriber = this.#pending.get(pending);
		if (!subscriber || subscriber.stream !== null || !this.#subscribers.has(subscriber)) {
			return false;
		}
		this.#make_room(subscriber);
		// a close listener of an evicted stream may have closed this registration
		if (!this.#subscribers.has(subscriber)) return false;
		subscriber.stream = stream;
		return true;
	}

	/**
	 * Send `data` to the admitted subscribers of `channel`, and to those with no channel
	 * filter. A pending registration is skipped, and nothing is queued for it.
	 */
	broadcast(channel: string, data: T): void {
		for (const subscriber of this.#subscribers) {
			if (subscriber.stream === null) continue;
			if (subscriber.channels === null || subscriber.channels.has(channel)) {
				subscriber.stream.send(data);
			}
		}
	}

	/**
	 * Close and remove every subscriber, pending or admitted, whose `scope` is `identity` or
	 * whose `groups` include it, for a revocation.
	 *
	 * @returns the number of subscribers removed
	 * @throws the first error a stream's `close` threw, after every match was attempted
	 */
	close_by_identity(identity: string): number {
		// never filter on admission: a pending registration has to be reachable
		return this.#close_where((subscriber) => matches_identity(subscriber, identity));
	}

	/**
	 * Close and remove every subscriber, pending or admitted, that `identity` matches as in
	 * `close_by_identity` and whose `required_roles` include `role`, for a revoked role.
	 *
	 * @returns the number of subscribers removed
	 * @throws the first error a stream's `close` threw, after every match was attempted
	 */
	close_by_role(identity: string, role: string): number {
		return this.#close_where(
			(subscriber) =>
				subscriber.required_roles.includes(role) && matches_identity(subscriber, identity)
		);
	}

	/**
	 * Close and remove every subscriber, pending or admitted, and leave the registry closing
	 * for good (class doc, "Shutdown"). `AppServer.close` runs it on a registry added to
	 * `deps.connection_closer` through `create_sse_connection_closer`.
	 *
	 * @returns the number of subscribers removed
	 * @throws the first error a stream's `close` threw, after every subscriber was attempted
	 */
	close_all(): number {
		// before any close, so a registration a close listener triggers is born closed too
		this.#closing = true;
		return this.#close_where(() => true);
	}

	#close_where(predicate: (subscriber: SubscriberEntry<T>) => boolean): number {
		// collect first, then close — avoids mutating the Set during iteration
		// (stream.close() fires on_close listeners which may call unsubscribe)
		const to_close: Array<SubscriberEntry<T>> = [];
		for (const subscriber of this.#subscribers) {
			if (predicate(subscriber)) to_close.push(subscriber);
		}
		let failed = false;
		let first_error: unknown;
		for (const subscriber of to_close) {
			// removed first, so a stream whose close throws is unregistered too
			this.#subscribers.delete(subscriber);
			try {
				subscriber.stream?.close();
			} catch (error) {
				if (!failed) {
					failed = true;
					first_error = error;
				}
			}
		}
		if (failed) throw first_error;
		return to_close.length;
	}

	#create_entry(options: SubscribeOptions | undefined): SubscriberEntry<T> {
		return {
			stream: null,
			channels: options?.channels && options.channels.length > 0 ? new Set(options.channels) : null,
			scope: options?.scope ?? null,
			groups: options?.groups && options.groups.length > 0 ? new Set(options.groups) : null,
			required_roles: [...(options?.required_roles ?? [])]
		};
	}

	/**
	 * Enforce the per-scope cap for one more admitted subscriber on the entry's scope.
	 * Evicted streams run their close listeners here, which may close the entry or the
	 * whole registry, so the caller checks for that before it attaches a stream.
	 */
	#make_room(subscriber: SubscriberEntry<T>): void {
		// the entry itself has no stream yet, so the eviction neither counts nor
		// removes it
		if (this.#max_per_scope != null && subscriber.scope !== null) {
			this.#enforce_scope_limit(subscriber.scope, this.#max_per_scope);
		}
	}

	/**
	 * Close `scope`'s oldest **admitted** subscribers until one more fits under
	 * `max`. Pending registrations are neither counted nor closed — a
	 * subscription that may yet be refused must not cost a live one its slot.
	 *
	 * Every victim is removed, then closed in its own `try`: a stream whose
	 * `close` throws is still unregistered, the rest are still closed, and the
	 * error is logged — it belongs to another subscriber, so it must not fail
	 * the admission that evicted it.
	 */
	#enforce_scope_limit(scope: string, max: number): void {
		const matching: Array<[SubscriberEntry<T>, SseStream<T>]> = [];
		for (const subscriber of this.#subscribers) {
			if (subscriber.scope === scope && subscriber.stream !== null) {
				matching.push([subscriber, subscriber.stream]);
			}
		}
		const overflow = matching.length - (max - 1);
		for (let i = 0; i < overflow; i++) {
			const [victim, stream] = matching[i]!;
			this.#subscribers.delete(victim);
			try {
				stream.close();
			} catch (error) {
				this.#log?.error('error closing a stream evicted by the cap:', error);
			}
		}
	}
}
