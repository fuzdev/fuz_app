/**
 * Reactive client for a keyset-paged find (`db/find_page.ts`): the loaded
 * rows, the cursor of the page after them, and the two fetches.
 *
 * A state class holds one per paged find and keeps its own slots for its
 * writes. `fetch` loads the first page into `rows`, through the `load` slot,
 * replacing what was loaded; `fetch_more` appends the page `next_cursor` names,
 * through the `more` slot. A reload aborts a page in flight and clears its error, so a
 * stale page never lands on the new first one. A write that removes rows
 * drops them with `remove`, keeping the loaded pages: a cursor names a
 * position, so the next page still starts after the last row loaded.
 *
 * @module
 */

import type { FindPage } from '../db/find_page.ts';
import { AsyncSlot } from './async_slot.svelte.ts';

export interface FindPagerOptions<T> {
	/**
	 * Fetch one page: the first when `cursor` is `null`, else the page after
	 * it. Called with the slot's signal, which aborts on supersession.
	 */
	fetch_page: (cursor: string | null, signal: AbortSignal) => Promise<FindPage<T>>;
}

/** The client of one keyset-paged find — see the module doc. */
export class FindPager<T> {
	readonly #fetch_page: FindPagerOptions<T>['fetch_page'];

	/** The first page's fetch. */
	readonly load = new AsyncSlot<void>();
	/** Each later page's fetch. */
	readonly more = new AsyncSlot<void>();

	/** The rows loaded so far, in the find's order. */
	rows: Array<T> = $state.raw([]);
	/** The cursor of the page after the loaded ones, `null` before the first page and once every row is loaded. */
	next_cursor: string | null = $state.raw(null);

	/** Whether a page past the loaded ones exists, `false` before the first page loads. */
	readonly has_more: boolean = $derived(this.next_cursor !== null);

	constructor(options: FindPagerOptions<T>) {
		this.#fetch_page = options.fetch_page;
	}

	/**
	 * Load the first page, replacing what was loaded. It drops a later page in
	 * flight, and its error. A failed load keeps the rows already there.
	 */
	async fetch(): Promise<void> {
		this.more.reset();
		await this.load.run(async (signal) => {
			const page = await this.#fetch_page(null, signal);
			if (signal.aborted) return;
			this.rows = page.rows;
			this.next_cursor = page.next_cursor;
		});
	}

	/**
	 * Append the next page, if there is one and no first page is loading. A call
	 * while a page is loading aborts that request and starts it again. After a
	 * failure, the next call retries the same page.
	 */
	async fetch_more(): Promise<void> {
		const cursor = this.next_cursor;
		if (cursor === null || this.load.loading) return;
		await this.more.run(async (signal) => {
			const page = await this.#fetch_page(cursor, signal);
			if (signal.aborted) return;
			this.rows = [...this.rows, ...page.rows];
			this.next_cursor = page.next_cursor;
		});
	}

	/**
	 * Return the pager to a new one's state, for one whose list changed, such as to another key or
	 * filter. It aborts both requests, and a page still in flight lands nowhere.
	 */
	reset(): void {
		this.load.reset();
		this.more.reset();
		this.rows = [];
		this.next_cursor = null;
	}

	/**
	 * Drop the loaded rows a write removed, keeping the loaded pages.
	 *
	 * @param removed - whether a row is gone
	 */
	remove(removed: (row: T) => boolean): void {
		this.rows = this.rows.filter((row) => !removed(row));
	}
}
