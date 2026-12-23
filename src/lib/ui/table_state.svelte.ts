/**
 * Reactive state for browsing a database table: a page of rows, its pagination,
 * and row deletes.
 *
 * @example
 * ```ts
 * const table = new TableState();
 * await table.fetch('posts', 0, 50);
 *
 * // pagination
 * if (table.has_next) {
 * 	table.go_next();
 * 	await table.fetch(table.table_name, table.offset, table.limit);
 * }
 *
 * // deletion
 * if (table.can_delete) {
 * 	const deleted = await table.delete_row(table.rows[0]);
 * }
 * ```
 *
 * @module
 */

import { AsyncSlot } from './async_slot.svelte.ts';
import { ui_fetch } from './ui_fetch.ts';
import {
	ThrownRequestError,
	to_request_error,
	to_request_error_from_response,
	type RequestError
} from './request_error.ts';
import { format_value } from './ui_format.ts';
import {
	DB_TABLE_ROWS_DEFAULT_LIMIT,
	DB_TABLE_ROWS_LIMIT_MAX,
	type ColumnInfo
} from '../http/db_routes.ts';

export class TableState {
	readonly list = new AsyncSlot<void>();

	table_name: string = $state.raw('');
	columns: Array<ColumnInfo> = $state.raw([]);
	rows: Array<Record<string, unknown>> = $state.raw([]);
	total = $state.raw(0);
	offset = $state.raw(0);
	limit = $state.raw(DB_TABLE_ROWS_DEFAULT_LIMIT);
	primary_key: string | null = $state.raw(null);
	/**
	 * Whether the server accepts a row `DELETE` on this table. `false` without a
	 * single-column primary key, and for a table it excludes by policy, such as
	 * the audit trail.
	 */
	deletable = $state.raw(false);
	/**
	 * The key of the row being deleted, as `format_value` writes it, so compare it
	 * with `format_value(row[primary_key])`. It tracks one delete: with two in
	 * flight, the first to finish clears it.
	 */
	deleting: string | null = $state.raw(null);
	/**
	 * Why the last delete failed. It stays through a `fetch`, one of another table
	 * included, until a later `delete_row` makes its request.
	 */
	delete_error: RequestError | null = $state.raw(null);

	/**
	 * Whether to offer a delete affordance at all. Gate rendering on this rather
	 * than on `primary_key`, which a policy-excluded table can have too: its button
	 * would do nothing, since `delete_row` returns `false` without a request.
	 */
	readonly can_delete = $derived(this.deletable && this.primary_key !== null);

	readonly showing_start = $derived(this.total === 0 ? 0 : this.offset + 1);
	readonly showing_end = $derived(Math.min(this.offset + this.rows.length, this.total));
	readonly has_prev = $derived(this.offset > 0);
	readonly has_next = $derived(this.offset + this.limit < this.total);

	/**
	 * Fetch a page of rows for `table_name` from `GET /api/db/tables/{table_name}`.
	 * `limit` is clamped to `[1, DB_TABLE_ROWS_LIMIT_MAX]`, the bounds the route
	 * takes. `offset` isn't, and the route refuses a negative one.
	 *
	 * Fetching another table clears the last one's rows at once, so none is shown, or offered
	 * for deletion, under the new table's name.
	 *
	 * `table_name`, `offset`, and `limit` are set at the call. When a fetch of the
	 * same table fails, they name the page it asked for and `rows` still holds the
	 * one before. A superseded fetch's answer is dropped.
	 */
	async fetch(table_name: string, offset = 0, limit = 100): Promise<void> {
		if (table_name !== this.table_name) {
			this.columns = [];
			this.rows = [];
			this.total = 0;
			this.primary_key = null;
			this.deletable = false;
		}
		this.table_name = table_name;
		this.offset = offset;
		this.limit = Math.max(1, Math.min(DB_TABLE_ROWS_LIMIT_MAX, limit));
		await this.list.run(async (signal) => {
			const response = await ui_fetch(
				`/api/db/tables/${table_name}?offset=${this.offset}&limit=${this.limit}`
			);
			if (!response.ok) {
				throw new ThrownRequestError(await to_request_error_from_response(response));
			}
			const data = await response.json();
			if (signal.aborted) return;
			this.columns = data.columns ?? [];
			this.rows = data.rows ?? [];
			this.total = data.total ?? 0;
			this.primary_key = data.primary_key ?? null;
			this.deletable = data.deletable ?? false;
		});
	}

	/** Move `offset` back a page, to 0 at least. It fetches nothing: call `fetch` after. */
	go_prev(): void {
		this.offset = Math.max(0, this.offset - this.limit);
	}

	/** Move `offset` on a page, unchecked against `has_next`. It fetches nothing: call `fetch` after. */
	go_next(): void {
		this.offset += this.limit;
	}

	/**
	 * Delete a row by its primary key via `DELETE /api/db/tables/{table_name}/rows/{pk}`.
	 * Once the server confirms, a row still in `rows` is dropped from it and `total`
	 * goes down by one.
	 *
	 * @returns `true` when the row was deleted. `false` with `delete_error` set when the
	 *   request failed, and `false` with no request made when `can_delete` is false or the
	 *   row's key is `null` or missing.
	 */
	async delete_row(row: Record<string, unknown>): Promise<boolean> {
		const { table_name, primary_key } = this;
		if (!this.can_delete || !primary_key) return false;

		const pk_value = row[primary_key];
		if (pk_value === null || pk_value === undefined) return false;

		const pk_str = format_value(pk_value);
		this.deleting = pk_str;
		this.delete_error = null;

		try {
			const response = await ui_fetch(
				`/api/db/tables/${table_name}/rows/${encodeURIComponent(pk_str)}`,
				{ method: 'DELETE' }
			);
			if (!response.ok) {
				this.delete_error = await to_request_error_from_response(response);
				return false;
			}
			// a switch to another table since then already dropped the row
			if (this.table_name === table_name) {
				const rows = this.rows.filter((r) => r[primary_key] !== pk_value);
				// a refetch since then left the row out, and its `total` was most likely read after the delete
				if (rows.length < this.rows.length) {
					this.rows = rows;
					this.total -= 1;
				}
			}
			return true;
		} catch (e) {
			this.delete_error = to_request_error(e);
			return false;
		} finally {
			this.deleting = null;
		}
	}
}
