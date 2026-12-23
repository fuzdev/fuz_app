/**
 * Keyed sibling of `AsyncSlot`, for an operation that runs once per row: each
 * key has its own slot, so a second `run` on a key aborts only that key's call,
 * and each key keeps its own error.
 *
 * A key's entry is created by its first `run` and stays after the run settles
 * or is aborted, so a component can show `error(key)` beside its row. `delete`
 * drops one entry, and `reset` all of them.
 *
 * The writes (`run`, `abort`, `abort_all`, `delete`, `reset`) read the map
 * untracked, so one called from an `$effect` doesn't make the effect depend
 * on the map it changes. Whatever `run`'s `fn` reads before its first await is
 * still tracked.
 *
 * @example
 * ```ts
 * class AdminInvitesState {
 *   readonly remove = new KeyedAsyncSlot<Uuid>();
 *
 *   async submit_delete(id: Uuid): Promise<void> {
 *     await this.remove.run(id, async () => {
 *       await this.#rpc().delete({invite_id: id});
 *     });
 *     if (this.remove.succeeded(id)) await this.fetch();
 *   }
 * }
 *
 * // In a template:
 * //   <button disabled={state.remove.loading(row.id)}>
 * //     {state.remove.loading(row.id) ? 'deleting…' : 'delete'}
 * //   </button>
 * //   {@const remove_error = state.remove.error(row.id)}
 * //   {#if remove_error}
 * //     <p>{format_request_error(remove_error, texts)}</p>
 * //   {/if}
 * ```
 *
 * @module
 */

import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';

import { AsyncSlot, type AsyncSlotOptions, type RunOptions } from './async_slot.svelte.ts';
import type { RequestError } from './request_error.ts';

/**
 * The options every key's `AsyncSlot` is created with. There is no `initial`,
 * since an entry doesn't exist until `run` creates it.
 */
export type KeyedAsyncSlotOptions<T, E = RequestError> = Omit<AsyncSlotOptions<T, E>, 'initial'>;

/**
 * Reactive container for many concurrent async operations, one `AsyncSlot` a key.
 *
 * Keys compare as a `Map`'s do, so join a composite key into one string, such as
 * the account id, a colon, and the role: a fresh object or array never matches
 * an earlier one. Use `void` for `T` when the response isn't worth keeping. `E`
 * is what `map_error` returns.
 *
 * Every getter and iterator is reactive.
 */
export class KeyedAsyncSlot<K, T = void, E = RequestError> {
	readonly #slots: SvelteMap<K, AsyncSlot<T, E>> = new SvelteMap();
	readonly #options: KeyedAsyncSlotOptions<T, E>;

	constructor(options: KeyedAsyncSlotOptions<T, E> = {}) {
		this.#options = options;
	}

	/** How many keys have an entry, whatever its status. */
	get size(): number {
		return this.#slots.size;
	}

	/** Whether `key` has an entry: `run` was called for it, with no `delete` or `reset` since. */
	has(key: K): boolean {
		return this.#slots.has(key);
	}

	/**
	 * The `AsyncSlot` for `key`, or `undefined` with no entry.
	 *
	 * For what the getters here leave out, such as `data`, `error_data`, and `set`.
	 */
	get(key: K): AsyncSlot<T, E> | undefined {
		return this.#slots.get(key);
	}

	/** Whether a run for `key` is in flight, `false` with no entry. */
	loading(key: K): boolean {
		return this.#slots.get(key)?.loading ?? false;
	}

	/**
	 * The error `key`'s slot holds, `null` with no entry. A retry clears it as it
	 * starts, unless `preserve_error_on_retry` is set.
	 */
	error(key: K): E | null {
		return this.#slots.get(key)?.error ?? null;
	}

	/** Whether `key`'s last run failed, `false` with no entry. */
	failed(key: K): boolean {
		return this.#slots.get(key)?.failed ?? false;
	}

	/**
	 * Whether `key`'s slot is at `'success'`, `false` with no entry. Aborting a run
	 * returns the slot there when an earlier one succeeded.
	 */
	succeeded(key: K): boolean {
		return this.#slots.get(key)?.succeeded ?? false;
	}

	keys(): IterableIterator<K> {
		return this.#slots.keys();
	}

	values(): IterableIterator<AsyncSlot<T, E>> {
		return this.#slots.values();
	}

	entries(): IterableIterator<[K, AsyncSlot<T, E>]> {
		return this.#slots.entries();
	}

	/**
	 * Run an async operation for `key`, as `AsyncSlot.run()` does. A second
	 * `run` on the same key aborts the first's signal and drops its result.
	 *
	 * @returns the resolved value on success; `undefined` on failure,
	 *   abort, or supersession
	 */
	async run(
		key: K,
		fn: (signal: AbortSignal) => Promise<T>,
		options?: RunOptions
	): Promise<T | undefined> {
		const slot = untrack(() => {
			let found = this.#slots.get(key);
			if (!found) {
				found = new AsyncSlot<T, E>(this.#options);
				this.#slots.set(key, found);
			}
			return found;
		});
		return slot.run(fn, options);
	}

	/**
	 * Abort the in-flight run for `key`, if any. The entry stays, with the
	 * status `AsyncSlot.abort()` leaves; `delete` removes it.
	 */
	abort(key: K, reason?: unknown): void {
		untrack(() => this.#slots.get(key)?.abort(reason));
	}

	/**
	 * Abort every in-flight run. Every entry stays; `reset` clears them too.
	 */
	abort_all(reason?: unknown): void {
		untrack(() => {
			for (const slot of this.#slots.values()) {
				slot.abort(reason);
			}
		});
	}

	/**
	 * Abort the in-flight run for `key`, if any, and remove its entry, which
	 * is how a UI dismisses a row's error.
	 *
	 * @returns whether the key had an entry
	 */
	delete(key: K): boolean {
		return untrack(() => {
			const slot = this.#slots.get(key);
			if (!slot) return false;
			slot.abort();
			return this.#slots.delete(key);
		});
	}

	/** Abort every in-flight run and remove every entry. */
	reset(): void {
		untrack(() => {
			for (const slot of this.#slots.values()) {
				slot.abort();
			}
			this.#slots.clear();
		});
	}
}
