/**
 * Reactive container for one async operation: its status, its payload, and its error.
 *
 * A state class holds a slot for each distinct operation (`list`, `create`), so
 * each has its own pending state and error. An operation that runs once per row
 * takes a `KeyedAsyncSlot`. Slots are composed, not subclassed, and a component can
 * call `state.list.run(...)` itself.
 *
 * @example
 * ```ts
 * class CellsState {
 *   readonly list = new AsyncSlot<{items: ReadonlyArray<CellJson>; next_cursor: string | null}>();
 *   readonly create = new AsyncSlot<{cell: CellJson}>();
 *
 *   async fetch() {
 *     await this.list.run((signal) => this.#api.cell_list({}, {signal}));
 *   }
 *
 *   async submit_new(input: CellCreateInput) {
 *     const result = await this.create.run(() => this.#api.cell_create(input));
 *     if (result) await this.fetch();
 *   }
 * }
 *
 * // In a template:
 * //   {#if cells.create.error}<p>{format_request_error(cells.create.error, texts)}</p>{/if}
 * ```
 *
 * @module
 */

import type { AsyncStatus } from '@fuzdev/fuz_util/async.ts';

import { to_request_error, type RequestError } from './request_error.ts';

export interface AsyncSlotOptions<T, E = RequestError> {
	/**
	 * Seeds `data` and starts the slot at `'success'`, for a resource the page
	 * already has. `undefined` seeds nothing.
	 */
	initial?: T;
	/**
	 * Converts what a run threw into `AsyncSlot.error`. It must not throw: `run`
	 * would then reject and leave the slot `'pending'`.
	 *
	 * @default to_request_error
	 */
	map_error?: (e: unknown) => E;
	/**
	 * Whether the last `error` and `error_data` stay while a retry is pending, and
	 * after one is aborted, so a component can show the failure beside a spinner. By
	 * default `run` clears them when it starts.
	 *
	 * @default false
	 */
	preserve_error_on_retry?: boolean;
}

export interface RunOptions {
	/**
	 * Aborts the run when it fires, as `AsyncSlot.abort` does. With one already
	 * aborted, `run` never calls its callback, but still aborts the run in flight.
	 */
	signal?: AbortSignal;
}

/**
 * Reactive container for a single async operation.
 *
 * `T` is the payload: use `void` when the response isn't worth keeping, or when the
 * state class stores it itself. `E` is what `map_error` returns.
 */
export class AsyncSlot<T = void, E = RequestError> {
	status: AsyncStatus = $state.raw('initial');
	/**
	 * What the last success returned, kept through a retry, a failure, and an abort.
	 * `undefined` before one, so `null` can be a payload.
	 */
	data: T | undefined = $state.raw<T | undefined>(undefined);
	/**
	 * What the last failed run threw, as `map_error` converted it, until cleared
	 * (`AsyncSlotOptions.preserve_error_on_retry`). A `RequestError` is worded by
	 * `format_request_error`.
	 */
	error: E | null = $state.raw(null);
	/** What the last failed run threw, before `map_error`. */
	error_data: unknown = $state.raw(null);

	readonly initial: boolean = $derived(this.status === 'initial');
	readonly loading: boolean = $derived(this.status === 'pending');
	readonly succeeded: boolean = $derived(this.status === 'success');
	readonly failed: boolean = $derived(this.status === 'failure');

	#controller: AbortController | null = null;
	/**
	 * Whether the slot has succeeded since it was created or `reset`, by a run,
	 * `set`, or the `initial` option. `abort` reads this and not `data`, which is
	 * `undefined` after a success when `T` is `void`.
	 */
	#has_succeeded: boolean = false;
	readonly #map_error: (e: unknown) => E;
	readonly #preserve_error: boolean;

	constructor(options: AsyncSlotOptions<T, E> = {}) {
		if (options.initial !== undefined) {
			this.data = options.initial;
			this.status = 'success';
			this.#has_succeeded = true;
		}
		this.#map_error = options.map_error ?? (to_request_error as (e: unknown) => E);
		this.#preserve_error = options.preserve_error_on_retry ?? false;
	}

	/**
	 * Run the operation and store its outcome. A throw becomes `error`, not a
	 * rejection.
	 *
	 * A second `run` aborts the first, and `abort` or `options.signal` aborts a run
	 * too. An aborted run stores nothing, whether it then resolves or throws, even
	 * when `fn` ignores its signal. What `fn` writes elsewhere isn't covered: check
	 * `signal.aborted` before writing.
	 *
	 * @param fn - the operation; forward its signal to `fetch` or an RPC client to cancel the request
	 * @returns what `fn` resolved with, or `undefined` when the run failed or was aborted. When `T` is `void`, `succeeded` tells a success from a failure, but not from an aborted run
	 */
	async run(
		fn: (signal: AbortSignal) => Promise<T>,
		options: RunOptions = {}
	): Promise<T | undefined> {
		this.#controller?.abort();
		const controller = new AbortController();
		this.#controller = controller;
		const external = options.signal;
		let external_handler: (() => void) | undefined;
		if (external) {
			if (external.aborted) {
				this.abort(external.reason);
				return undefined;
			}
			// The listener is removed in the `finally`, so a long-lived external
			// signal doesn't collect one per run.
			external_handler = () => {
				if (this.#controller === controller) this.abort(external.reason);
			};
			external.addEventListener('abort', external_handler, { once: true });
		}

		this.status = 'pending';
		if (!this.#preserve_error) {
			this.error = null;
			this.error_data = null;
		}

		try {
			const result = await fn(controller.signal);
			// superseded or aborted: `#controller` is another run's, or `null`
			if (this.#controller !== controller) return undefined;
			this.data = result;
			this.error = null;
			this.error_data = null;
			this.status = 'success';
			this.#has_succeeded = true;
			return result;
		} catch (e) {
			if (this.#controller !== controller) return undefined;
			this.error = this.#map_error(e);
			this.error_data = e;
			this.status = 'failure';
			return undefined;
		} finally {
			if (external_handler) external?.removeEventListener('abort', external_handler);
			if (this.#controller === controller) this.#controller = null;
		}
	}

	#clear_controller(reason?: unknown): void {
		this.#controller?.abort(reason);
		this.#controller = null;
	}

	/**
	 * Abort the run in flight. Does nothing without one.
	 *
	 * `status` goes at once to `'success'` if the slot has succeeded since it was created
	 * or `reset` (the `initial` option and `set` count), else to `'initial'`. It never goes back to `'failure'`,
	 * even when the aborted run was a retry of a failed one.
	 */
	abort(reason?: unknown): void {
		if (!this.#controller) return;
		this.#clear_controller(reason);
		this.status = this.#has_succeeded ? 'success' : 'initial';
	}

	/**
	 * Replace `data` and mark the slot `'success'`, for a value another call already
	 * returned. Aborts the run in flight, whose late result would overwrite it.
	 */
	set(data: T): void {
		this.#clear_controller();
		this.data = data;
		this.status = 'success';
		this.#has_succeeded = true;
		this.error = null;
		this.error_data = null;
	}

	/**
	 * Return the slot to a new one's state, without the `initial` option's seed, and
	 * abort the run in flight.
	 */
	reset(): void {
		this.#clear_controller();
		this.status = 'initial';
		this.data = undefined;
		this.error = null;
		this.error_data = null;
		this.#has_succeeded = false;
	}
}
