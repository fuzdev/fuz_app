/**
 * In-memory sliding window rate limiter, one budget per key, such as a client
 * address or an account id. Its state resets when the process restarts.
 *
 * **Reserve, then settle.** A handler that checks the limiter, awaits work,
 * and records afterwards lets every request of a concurrent burst pass the
 * check before any of them records. `RateLimiter.try_reserve` closes that: it
 * admits an attempt and counts it in flight in one synchronous step. The attempt
 * counts against the cap until its `RateLimitReservation` is settled: `record`
 * keeps it as an attempt, `release` gives it back. A handler whose outcome
 * decides whether the attempt counts reserves, and releases in a `finally`.
 * `check` then `record` is for a caller that does both in one synchronous step.
 *
 * **Attempts count while in flight, whatever their outcome**, so a burst of
 * *correct* concurrent attempts from one key is capped too. The password
 * surfaces therefore reserve with `RateLimiter.reserve`, which waits briefly
 * for a slot.
 *
 * @module
 */

import { LruMap } from '@fuzdev/fuz_util/lru_map.ts';
import { literals, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { PERIODIC_INTERVAL_MS_MAX } from './periodic.ts';

/**
 * What a route's or an action's rate limiter is keyed on.
 *
 * - `'ip'` — the client address, an IPv6 one by its `/64` (`rate_limit_ip_key`)
 * - `'account'` — the account id. A login that finds no account keys on the
 *   identifier it submitted, and a signup on its username. Actions have a limiter
 *   of their own.
 * - `'both'` — both keys
 * - `'mutation'` — actions only: the account id, on a limiter of its own
 *   (`default_action_mutation_rate_limit`), so a high-rate write path and the
 *   `'account'` budget don't spend each other
 *
 * The action dispatcher charges the limiter an action's spec names. On a route
 * spec it is metadata: the route's handler wires its own limiter.
 */
export const RateLimitKey = literals(['ip', 'account', 'both', 'mutation']);
export type RateLimitKey = Infer<typeof RateLimitKey>;

/**
 * The default cap on tracked keys, meant to sit well above the traffic of a
 * single-instance deployment. It keeps an attacker who rotates source addresses from growing the
 * map without bound. Each key also holds a timestamp per recorded attempt, so
 * the memory a full map takes grows with `max_attempts`.
 */
export const DEFAULT_RATE_LIMITER_MAX_KEYS = 100_000;

export interface RateLimiterOptions {
	/**
	 * Most attempts allowed within the window, a safe integer ≥ 0. `0` refuses
	 * every attempt, with the window's length as `retry_after`.
	 */
	max_attempts: number;
	/**
	 * Length of the sliding window in milliseconds, a safe integer ≥ 0. With `0` a
	 * recorded attempt expires at once, so only attempts in flight count.
	 */
	window_ms: number;
	/**
	 * Milliseconds between prunes of expired attempts, an integer from `0` to
	 * `PERIODIC_INTERVAL_MS_MAX`. `0` starts no timer.
	 */
	cleanup_interval_ms: number;
	/**
	 * Most keys tracked, a positive safe integer. A new key past it evicts the
	 * least recently used one, which starts over with a fresh budget, its attempts in
	 * flight forgotten. So set it well above the distinct keys a window can see.
	 * `null` removes the cap, for a key set known to be closed.
	 *
	 * @default DEFAULT_RATE_LIMITER_MAX_KEYS
	 */
	max_keys?: number | null;
}

/**
 * Default options for per-IP auth rate limiting: 5 attempts per 15 minutes, for
 * each of the three per-surface IP limiters (login + password change, signup,
 * bootstrap).
 *
 * It bounds guessing credentials from one address, so a shared address gets its
 * headroom from a limiter per surface, not from a higher cap.
 * The Rust spine's `DEFAULT_LOGIN_IP_RATE_LIMIT` matches.
 */
export const default_login_ip_rate_limit: RateLimiterOptions = {
	max_attempts: 5,
	window_ms: 15 * 60_000,
	cleanup_interval_ms: 5 * 60_000,
	max_keys: DEFAULT_RATE_LIMITER_MAX_KEYS
};

/** Default options for the per-account limiters (login + password change, signup): 10 attempts per 30 minutes. */
export const default_login_account_rate_limit: RateLimiterOptions = {
	max_attempts: 10,
	window_ms: 30 * 60_000,
	cleanup_interval_ms: 5 * 60_000,
	max_keys: DEFAULT_RATE_LIMITER_MAX_KEYS
};

/**
 * Default options for per-account successful-login rate limiting: 30 per 15
 * minutes. Charged only by a login that mints a session, keyed by the account's
 * id, and never reset. It bounds the sessions and `login` audit rows one
 * account's credentials can mint, where the failure bucket
 * (`default_login_account_rate_limit`) resets on every success. The Rust spine's
 * default matches.
 */
export const default_login_success_rate_limit: RateLimiterOptions = {
	max_attempts: 30,
	window_ms: 15 * 60_000,
	cleanup_interval_ms: 5 * 60_000,
	max_keys: DEFAULT_RATE_LIMITER_MAX_KEYS
};

/**
 * Default options for per-IP action rate limiting: 600 attempts per 15 minutes,
 * one budget for all the actions of the `'ip'` and `'both'` classes, over HTTP RPC
 * and WebSocket together. Permissive: it catches runaway scripts and mass
 * probing. Callers behind one address share it.
 * `AppServerOptions.action_method_rate_limits` caps a single method further.
 */
export const default_action_ip_rate_limit: RateLimiterOptions = {
	max_attempts: 600,
	window_ms: 15 * 60_000,
	cleanup_interval_ms: 5 * 60_000,
	max_keys: DEFAULT_RATE_LIMITER_MAX_KEYS
};

/**
 * Default options for per-account action rate limiting: 1200 attempts per 15
 * minutes, one budget for all the actions of the `'account'` and `'both'` classes,
 * over HTTP RPC and WebSocket together. Permissive: 80 a minute sustained is well
 * above a person's admin work.
 */
export const default_action_account_rate_limit: RateLimiterOptions = {
	max_attempts: 1200,
	window_ms: 15 * 60_000,
	cleanup_interval_ms: 5 * 60_000,
	max_keys: DEFAULT_RATE_LIMITER_MAX_KEYS
};

/**
 * Default options for the per-account mutation budget: 2400 attempts per 15
 * minutes, one budget for all the actions of the `'mutation'` class, over HTTP RPC
 * and WebSocket together. Sized for interactive writes, such as dragging a map
 * pin, while bounding the rows and audit entries one account can write. The Rust
 * spine's default matches.
 */
export const default_action_mutation_rate_limit: RateLimiterOptions = {
	max_attempts: 2400,
	window_ms: 15 * 60_000,
	cleanup_interval_ms: 5 * 60_000,
	max_keys: DEFAULT_RATE_LIMITER_MAX_KEYS
};

/**
 * Whether a server builds the rate limiters it is not handed
 * (`AppServerOptions.rate_limiters`).
 *
 * - `'enforced'` — every limiter left out of the options is a default
 *   instance. The default, and the one mode for production.
 * - `'disabled_for_testing'` — every limiter left out is `null`, so nothing
 *   is throttled. For in-process test apps and test binaries: they drive many
 *   round-trips from one address, and a success never refunds an IP bucket
 *   (`RateLimiter.reset`), so a suite's failed logins would get its later ones
 *   refused. The server logs a warning and prints
 *   `RATE_LIMITERS_DISABLED_BANNER`.
 *
 * A limiter passed explicitly, an instance or `null`, wins over the mode, so a
 * rate-limit test enables just the limiter it pins.
 *
 * Twin of the Rust spine's `fuz_auth::RateLimiterMode`.
 */
export type RateLimiterMode = 'enforced' | 'disabled_for_testing';

/**
 * The stderr line a process prints the first time `'disabled_for_testing'`
 * leaves a limiter `null` — the same text as the Rust spine's.
 */
export const RATE_LIMITERS_DISABLED_BANNER =
	'!!! RATE LIMITERS DISABLED — test-only mode. A production server must never print this.';

let rate_limiters_disabled_announced = false;

/**
 * Print `RATE_LIMITERS_DISABLED_BANNER` to stderr, once per module instance.
 *
 * It goes to `console.error` as well as the server's logged warning, so a
 * deployment that reached this mode by mistake shows it even with the logger
 * silenced. Twin of the banner in the Rust spine's `RateLimiterMode::limiter`.
 */
export const announce_rate_limiters_disabled = (): void => {
	if (rate_limiters_disabled_announced) return;
	rate_limiters_disabled_announced = true;
	console.error(RATE_LIMITERS_DISABLED_BANNER);
};

/**
 * `retry_after` reported while a key is at its cap only because of attempts
 * still in flight. Those settle within a request's lifetime, so the earliest
 * moment worth retrying is the next second, not the oldest recorded attempt's
 * expiry. Mirrors the Rust spine's `IN_FLIGHT_RETRY_AFTER_SECONDS`.
 */
export const IN_FLIGHT_RETRY_AFTER_SECONDS = 1;

/**
 * How long `RateLimiter.reserve` waits by default for a slot when the key is at
 * its cap only because of attempts still in flight. Mirrors the Rust spine's
 * `RESERVATION_WAIT_MAX`.
 *
 * Attempts in flight settle within a request's lifetime, so a short wait can turn
 * the refusal of a correct login into a late success.
 */
export const RESERVATION_WAIT_MAX_MS = 5_000;

export interface RateLimitResult {
	/**
	 * From `check`, whether an attempt would be admitted now. From `record`, whether
	 * the attempt just recorded fit under the cap: the one that fills it is
	 * allowed, with `remaining` 0.
	 */
	allowed: boolean;
	/** Attempts left before the cap, counting the ones in flight. */
	remaining: number;
	/**
	 * Seconds to wait before retrying, 0 if allowed: until the oldest recorded attempt
	 * expires, `IN_FLIGHT_RETRY_AFTER_SECONDS` when the key is at its cap only because of
	 * attempts in flight, or the whole window (at least 1) when `max_attempts` is 0.
	 */
	retry_after: number;
}

/**
 * An attempt admitted by `RateLimiter.try_reserve` or `RateLimiter.reserve`,
 * counted against the key's cap until settled.
 *
 * The first call of `record` or `release` settles it, and later calls do nothing.
 * So call `record` where the outcome is known, and `release` in a `finally`. If
 * the key was evicted meanwhile (`RateLimiterOptions.max_keys`), `record` still
 * counts against the key and `release` has nothing to give back.
 */
export interface RateLimitReservation {
	/**
	 * Settle as a recorded attempt.
	 *
	 * @param now - current timestamp in ms (defaults to `Date.now()`)
	 */
	record: (now?: number) => void;
	/** Settle without recording an attempt. */
	release: () => void;
}

/** A refusal's `retry_after` is in seconds, as in `RateLimitResult`. */
export type RateLimitReserveResult =
	{ ok: true; reservation: RateLimitReservation } | { ok: false; retry_after: number };

export interface RateLimitReserveOptions {
	/**
	 * How long to wait for a slot, in milliseconds.
	 *
	 * @default RESERVATION_WAIT_MAX_MS
	 */
	max_wait_ms?: number;
	/**
	 * Ends the wait with a refusal when aborted. Pass the request's signal. A free
	 * slot is reserved even when it is already aborted.
	 */
	signal?: AbortSignal;
}

/** The reservation a disabled limiter hands out: settling it does nothing. */
const INERT_RESERVATION: RateLimitReservation = Object.freeze({
	record: () => {},
	release: () => {}
});

/**
 * One key's attempts: recorded timestamps plus attempts reserved and not yet
 * settled. A reservation holds its entry by identity, so after an eviction it
 * never takes from the in-flight count of a newer entry under the same key.
 */
interface RateLimitEntry {
	timestamps: Array<number>;
	in_flight: number;
}

/** The reservations parked on one key, and the wakers its next wake runs. */
interface RateLimitKeyWaiters {
	count: number;
	wakers: Set<() => void>;
}

/** Where a key stands against its cap. */
type RateLimitLoad =
	| { kind: 'free'; used: number }
	| { kind: 'recorded'; retry_after: number }
	| { kind: 'in_flight' };

const entry_is_idle = (entry: RateLimitEntry): boolean =>
	entry.timestamps.length === 0 && entry.in_flight === 0;

/**
 * Sliding window rate limiter. Each key holds the timestamps of its recorded
 * attempts, and a count of the attempts reserved and not yet settled.
 *
 * @see `docs/security.md` §Rate Limiting for which surface charges which limiter
 */
export class RateLimiter {
	readonly options: RateLimiterOptions;

	/** Key → recorded attempt timestamps + attempts in flight. */
	readonly #attempts: Map<string, RateLimitEntry> | LruMap<string, RateLimitEntry>;

	#cleanup_timer: ReturnType<typeof setInterval> | null = null;

	/**
	 * `reserve` calls parked on a key at its in-flight cap, per key, with the
	 * wakers that key's settles, records, and resets run so each re-decides.
	 * Held apart from the attempts map, so evicting a key's entry strands none
	 * of its waiters. A key's slot is removed when its last waiter leaves.
	 */
	readonly #waiters: Map<string, RateLimitKeyWaiters> = new Map();

	/** @throws RangeError when an option is outside the range its field documents */
	constructor(options: RateLimiterOptions) {
		for (const field of ['max_attempts', 'window_ms', 'cleanup_interval_ms'] as const) {
			const value = options[field];
			if (!Number.isSafeInteger(value) || value < 0) {
				throw new RangeError(`RateLimiterOptions.${field} must be a safe integer ≥ 0: ${value}`);
			}
		}
		if (options.cleanup_interval_ms > PERIODIC_INTERVAL_MS_MAX) {
			throw new RangeError(
				`RateLimiterOptions.cleanup_interval_ms must be at most ${PERIODIC_INTERVAL_MS_MAX}: ${options.cleanup_interval_ms}`
			);
		}
		if (
			options.max_keys !== undefined &&
			options.max_keys !== null &&
			!(Number.isSafeInteger(options.max_keys) && options.max_keys > 0)
		) {
			throw new RangeError(
				`RateLimiterOptions.max_keys must be null or a positive safe integer: ${options.max_keys}`
			);
		}
		this.options = options;
		const max_keys =
			options.max_keys === undefined ? DEFAULT_RATE_LIMITER_MAX_KEYS : options.max_keys;
		this.#attempts = max_keys === null ? new Map() : new LruMap<string, RateLimitEntry>(max_keys);
		if (options.cleanup_interval_ms > 0) {
			this.#cleanup_timer = setInterval(() => this.cleanup(), options.cleanup_interval_ms);
			// Allow the process to exit even if the timer is still active.
			if (typeof this.#cleanup_timer === 'object' && 'unref' in this.#cleanup_timer) {
				this.#cleanup_timer.unref();
			}
		}
	}

	/** Number of tracked keys, counting one whose attempts have all expired until it is pruned. */
	get size(): number {
		return this.#attempts.size;
	}

	/**
	 * Keys with a `reserve` call waiting on them. The twin of the Rust spine's
	 * test-only `waiter_keys`.
	 *
	 * @internal
	 */
	get waiter_keys(): number {
		return this.#waiters.size;
	}

	/**
	 * What `console.log` and `util.inspect` print: `options` and `size`, never the
	 * tracked keys, which can be usernames and IP addresses.
	 */
	[Symbol.for('nodejs.util.inspect.custom')](): { options: RateLimiterOptions; size: number } {
		return { options: this.options, size: this.size };
	}

	/**
	 * Whether `key` has room for another attempt, counting recorded attempts and
	 * the ones in flight. Records nothing.
	 *
	 * A check followed by an awaited operation and then a `record` lets a
	 * concurrent burst past the cap. Reserve with `try_reserve` instead.
	 *
	 * @param now - current timestamp in ms
	 * @mutates internal map - prunes `key`'s expired timestamps, and removes the key when nothing is left
	 */
	check(key: string, now: number = Date.now()): RateLimitResult {
		const load = this.#load(key, now);
		switch (load.kind) {
			case 'free':
				return { allowed: true, remaining: this.options.max_attempts - load.used, retry_after: 0 };
			case 'recorded':
				return { allowed: false, remaining: 0, retry_after: load.retry_after };
			case 'in_flight':
				return { allowed: false, remaining: 0, retry_after: IN_FLIGHT_RETRY_AFTER_SECONDS };
		}
	}

	/** Where `key` stands against the cap, pruning expired timestamps first. */
	#load(key: string, now: number): RateLimitLoad {
		const { max_attempts, window_ms } = this.options;
		// A cap of zero refuses before reading the key: no entry is created or
		// promoted, and no reservation parks. The wait it names is the whole
		// window, at least a second.
		if (max_attempts === 0) {
			return { kind: 'recorded', retry_after: Math.max(1, Math.ceil(window_ms / 1000)) };
		}
		const entry = this.#attempts.get(key);
		if (!entry) return { kind: 'free', used: 0 };

		const cutoff = now - window_ms;
		const active = entry.timestamps.filter((t) => t > cutoff);
		entry.timestamps = active;
		// A key with attempts in flight stays even with no live timestamp:
		// deleting it would drop the count it carries.
		if (entry_is_idle(entry)) {
			this.#attempts.delete(key);
			return { kind: 'free', used: 0 };
		}
		// At the cap on recorded attempts alone, wait for the oldest; at the
		// cap only with the in-flight attempts counted, a release frees a slot.
		if (active.length >= max_attempts) {
			return { kind: 'recorded', retry_after: Math.ceil((active[0]! + window_ms - now) / 1000) };
		}
		const used = active.length + entry.in_flight;
		return used < max_attempts ? { kind: 'free', used } : { kind: 'in_flight' };
	}

	/**
	 * Record an attempt for `key`, over the cap or not, and return where that
	 * leaves the key.
	 *
	 * @param now - current timestamp in ms
	 * @mutates internal map - appends `now` to the timestamps for `key`, after pruning expired ones
	 */
	record(key: string, now: number = Date.now()): RateLimitResult {
		const { max_attempts, window_ms } = this.options;
		const cutoff = now - window_ms;

		let entry = this.#attempts.get(key);
		if (entry) {
			// Prune expired entries in place.
			entry.timestamps = entry.timestamps.filter((t) => t > cutoff);
			entry.timestamps.push(now);
		} else {
			entry = { timestamps: [now], in_flight: 0 };
			this.#attempts.set(key, entry);
		}
		// A parked reservation re-decides: the key may now be at its cap on
		// recorded attempts, which refuses it at once.
		this.#wake(key);

		const count = entry.timestamps.length + entry.in_flight;
		if (count <= max_attempts) {
			return { allowed: true, remaining: max_attempts - count, retry_after: 0 };
		}
		return this.check(key, now);
	}

	/**
	 * Admit an attempt for `key` and count it in flight, in one synchronous step.
	 * Refuses, reserving nothing, when recorded and in-flight attempts already
	 * reach the cap.
	 *
	 * Settle the reservation, with a `release` in a `finally`. It doesn't expire with
	 * the window.
	 *
	 * @param now - current timestamp in ms
	 * @mutates internal map - increments `key`'s in-flight count
	 */
	try_reserve(key: string, now: number = Date.now()): RateLimitReserveResult {
		const checked = this.check(key, now);
		if (!checked.allowed) return { ok: false, retry_after: checked.retry_after };
		return { ok: true, reservation: this.#admit(key) };
	}

	/**
	 * `try_reserve`, waiting up to `max_wait_ms` for a slot when the key is at
	 * its cap only because of attempts still in flight.
	 *
	 * Each settle, record, and reset on the key makes every call waiting on it
	 * decide again: a free slot is reserved, and a key at its cap on recorded
	 * attempts is refused at once, with the wait until the oldest expires.
	 *
	 * Refuses with `IN_FLIGHT_RETRY_AFTER_SECONDS` when `max_wait_ms` runs out, when
	 * `signal` aborts the wait, and at once when `max_attempts` calls already wait on
	 * the key, so a flood can't park requests without bound. The calls waiting are no
	 * queue: one can lose every race for a freed slot until its wait runs out.
	 *
	 * @mutates internal map - increments `key`'s in-flight count on admission
	 */
	async reserve(
		key: string,
		options: RateLimitReserveOptions = {}
	): Promise<RateLimitReserveResult> {
		const { max_wait_ms = RESERVATION_WAIT_MAX_MS, signal } = options;
		const deadline = Date.now() + max_wait_ms;
		let parked = false;
		try {
			for (;;) {
				const load = this.#load(key, Date.now());
				if (load.kind === 'free') {
					this.#leave(key, parked);
					parked = false;
					return { ok: true, reservation: this.#admit(key) };
				}
				if (load.kind === 'recorded') return { ok: false, retry_after: load.retry_after };
				if (!parked) {
					let waiters = this.#waiters.get(key);
					if (waiters && waiters.count >= this.options.max_attempts) {
						return { ok: false, retry_after: IN_FLIGHT_RETRY_AFTER_SECONDS };
					}
					if (!waiters) {
						waiters = { count: 0, wakers: new Set() };
						this.#waiters.set(key, waiters);
					}
					waiters.count++;
					parked = true;
				}
				const remaining_ms = deadline - Date.now();
				if (remaining_ms <= 0 || !(await this.#wait_for_wake(key, remaining_ms, signal))) {
					return { ok: false, retry_after: IN_FLIGHT_RETRY_AFTER_SECONDS };
				}
			}
		} finally {
			this.#leave(key, parked);
		}
	}

	/** Leave `key`'s waiters, if parked there; the last one out removes the key's slot. */
	#leave(key: string, parked: boolean): void {
		if (!parked) return;
		const waiters = this.#waiters.get(key);
		if (!waiters) return;
		waiters.count--;
		if (waiters.count <= 0) this.#waiters.delete(key);
	}

	/** Resolves `true` on `key`'s next wake, `false` on timeout or abort; cleans up either way. */
	#wait_for_wake(
		key: string,
		timeout_ms: number,
		signal: AbortSignal | undefined
	): Promise<boolean> {
		return new Promise((resolve) => {
			const wakers = this.#waiters.get(key)?.wakers;
			if (signal?.aborted || !wakers) {
				resolve(false);
				return;
			}
			const done = (woke: boolean): void => {
				wakers.delete(waker);
				clearTimeout(timer);
				signal?.removeEventListener('abort', on_abort);
				resolve(woke);
			};
			const waker = (): void => done(true);
			const on_abort = (): void => done(false);
			// past the largest delay a timer honors, `setTimeout` fires after a millisecond
			const timer = setTimeout(() => done(false), Math.min(timeout_ms, PERIODIC_INTERVAL_MS_MAX));
			wakers.add(waker);
			signal?.addEventListener('abort', on_abort, { once: true });
		});
	}

	/** Run the wakers of the reservations parked on `key`. */
	#wake(key: string): void {
		const wakers = this.#waiters.get(key)?.wakers;
		if (!wakers) return;
		for (const waker of [...wakers]) waker();
	}

	/** Count one more attempt in flight on `key`, already found free. */
	#admit(key: string): RateLimitReservation {
		let entry = this.#attempts.get(key);
		if (!entry) {
			// A fresh key past `max_keys` evicts the least-recently-used entry,
			// in-flight attempts and all; their reservations settle as no-ops
			// (release) or count against whatever the key holds then (record).
			entry = { timestamps: [], in_flight: 0 };
			this.#attempts.set(key, entry);
		}
		entry.in_flight++;
		const reserved = entry;
		let settled = false;
		const settle = (record: boolean, settle_now: number): void => {
			if (settled) return;
			settled = true;
			this.#settle(key, reserved, record, settle_now);
		};
		return {
			record: (record_now = Date.now()) => settle(true, record_now),
			release: () => settle(false, Date.now())
		};
	}

	#settle(key: string, reserved: RateLimitEntry, record: boolean, now: number): void {
		const current = this.#attempts.get(key);
		if (current !== reserved) {
			// The reserved entry was evicted, so there is no in-flight count to
			// give back. A record still counts, against whatever the key holds now.
			if (record) this.record(key, now);
			else this.#wake(key);
			return;
		}
		reserved.in_flight = Math.max(0, reserved.in_flight - 1);
		if (record) {
			const cutoff = now - this.options.window_ms;
			reserved.timestamps = reserved.timestamps.filter((t) => t > cutoff);
			reserved.timestamps.push(now);
		} else if (entry_is_idle(reserved)) {
			this.#attempts.delete(key);
		}
		this.#wake(key);
	}

	/**
	 * Forget the recorded attempts of `key`. Attempts in flight still count.
	 *
	 * **Never reset an IP key on a success.** Every account reachable from an address
	 * shares its key. If one success cleared it, an attacker could interleave their
	 * own logins, or throwaway accounts where signup is open, with guesses against
	 * other accounts, and guess without limit from one address.
	 *
	 * An account key is safe to reset after a successful auth, which forgives the
	 * user's own typos: it takes that account's credential, and it widens the budget
	 * of that account alone.
	 *
	 * @mutates internal map - removes the entry for `key`, or clears its timestamps while attempts are in flight
	 */
	reset(key: string): void {
		const entry = this.#attempts.get(key);
		if (entry && entry.in_flight > 0) {
			entry.timestamps = [];
		} else {
			this.#attempts.delete(key);
		}
		this.#wake(key);
	}

	/**
	 * Prune every key's expired timestamps, and remove the keys left with none and
	 * with no attempt in flight. The timer runs it every `cleanup_interval_ms`.
	 *
	 * @param now - current timestamp in ms
	 */
	cleanup(now: number = Date.now()): void {
		const cutoff = now - this.options.window_ms;
		const entries = [...this.#attempts];
		for (const [key, entry] of entries) {
			entry.timestamps = entry.timestamps.filter((t) => t > cutoff);
			if (entry_is_idle(entry)) {
				this.#attempts.delete(key);
			}
		}
	}

	/** Stop the cleanup timer. Safe to call multiple times. */
	dispose(): void {
		if (this.#cleanup_timer !== null) {
			clearInterval(this.#cleanup_timer);
			this.#cleanup_timer = null;
		}
	}
}

/**
 * `RateLimiter.try_reserve` against a limiter that may be absent.
 *
 * With no limiter (disabled), or no key (the success budget of a login that finds no
 * account, say), it admits the attempt with a reservation that does nothing, so a
 * handler reserves and settles the same way whether or not the surface is limited.
 * Twin of the Rust spine's `try_reserve_optional`.
 *
 * @param now - current timestamp in ms
 */
export const try_reserve_optional = (
	limiter: RateLimiter | null,
	key: string | null,
	now: number = Date.now()
): RateLimitReserveResult => {
	if (!limiter || key === null) return { ok: true, reservation: INERT_RESERVATION };
	return limiter.try_reserve(key, now);
};

/**
 * `RateLimiter.reserve` against a limiter that may be absent. With no limiter or no
 * key it admits the attempt at once, with a reservation that does nothing. Twin of
 * the Rust spine's `reserve_optional`.
 */
export const reserve_optional = async (
	limiter: RateLimiter | null,
	key: string | null,
	options?: RateLimitReserveOptions
): Promise<RateLimitReserveResult> => {
	if (!limiter || key === null) return { ok: true, reservation: INERT_RESERVATION };
	return limiter.reserve(key, options);
};

/**
 * Create a `RateLimiter`, with `default_login_ip_rate_limit` for each option left out.
 *
 * @throws RangeError when an option is outside the range its field documents
 */
export const create_rate_limiter = (options?: Partial<RateLimiterOptions>): RateLimiter => {
	return new RateLimiter({ ...default_login_ip_rate_limit, ...options });
};
