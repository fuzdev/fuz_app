// @vitest-environment jsdom

/**
 * Tests for `TableState` — database table browser UI state.
 *
 * @module
 */

import { describe, test, assert, vi, beforeEach, afterEach } from 'vitest';

import { TableState } from '#lib/ui/table_state.svelte.ts';
import { DB_TABLE_ROWS_LIMIT_MAX } from '#lib/http/db_routes.ts';

const json_response = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});

let fetch_mock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	fetch_mock = vi.fn();
	globalThis.fetch = fetch_mock as typeof fetch;
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('TableState.fetch', () => {
	test('populates rows, columns, and total on success', async () => {
		const columns = [{ name: 'id', type: 'uuid' }];
		const rows = [{ id: '1' }, { id: '2' }];
		fetch_mock.mockResolvedValueOnce(
			json_response({ columns, rows, total: 2, primary_key: 'id', deletable: true })
		);

		const state = new TableState();
		await state.fetch('accounts');

		assert.strictEqual(state.table_name, 'accounts');
		assert.strictEqual(state.rows.length, 2);
		assert.strictEqual(state.columns.length, 1);
		assert.strictEqual(state.total, 2);
		assert.strictEqual(state.primary_key, 'id');
		assert.strictEqual(state.deletable, true);
		assert.strictEqual(state.can_delete, true);
		assert.strictEqual(state.list.error, null);
	});

	test('a non-ok response is a RequestError with its status and code', async () => {
		fetch_mock.mockResolvedValueOnce(
			json_response({ error: 'table_not_found', message: 'No such table.' }, 404)
		);

		const state = new TableState();
		await state.fetch('nonexistent');

		assert.deepStrictEqual(state.list.error, {
			kind: 'response',
			status: 404,
			code: 'table_not_found',
			message: 'No such table.'
		});
	});

	test('a 2xx body that is not JSON is unexpected, not a failed request', async () => {
		fetch_mock.mockResolvedValueOnce(new Response('<!doctype html>', { status: 200 }));

		const state = new TableState();
		await state.fetch('accounts');

		assert.strictEqual(state.list.error?.kind, 'unexpected');
	});

	test('a fetch that rejects is a connection failure', async () => {
		fetch_mock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

		const state = new TableState();
		await state.fetch('accounts');

		assert.deepStrictEqual(state.list.error, { kind: 'connection', message: 'Failed to fetch' });
	});

	test('fetches from correct endpoint with query params', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ columns: [], rows: [], total: 0 }));

		const state = new TableState();
		await state.fetch('accounts', 50, 25);

		const url = fetch_mock.mock.calls[0]![0] as string;
		assert.ok(url.includes('/api/db/tables/accounts'));
		assert.ok(url.includes('offset=50'));
		assert.ok(url.includes('limit=25'));
	});

	test('clamps limit to DB_TABLE_ROWS_LIMIT_MAX', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ columns: [], rows: [], total: 0 }));

		const state = new TableState();
		await state.fetch('accounts', 0, DB_TABLE_ROWS_LIMIT_MAX + 1000);

		assert.strictEqual(state.limit, DB_TABLE_ROWS_LIMIT_MAX);
	});

	test('clamps limit minimum to 1', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ columns: [], rows: [], total: 0 }));

		const state = new TableState();
		await state.fetch('accounts', 0, 0);

		assert.strictEqual(state.limit, 1);
	});

	test('clamps negative limit to 1', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ columns: [], rows: [], total: 0 }));

		const state = new TableState();
		await state.fetch('accounts', 0, -10);

		assert.strictEqual(state.limit, 1);
	});

	test('loading is false after fetch completes', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ columns: [], rows: [], total: 0 }));

		const state = new TableState();
		await state.fetch('accounts');

		assert.strictEqual(state.list.loading, false);
	});

	test('sets error_data on non-ok response', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'table_not_found' }, 404));

		const state = new TableState();
		await state.fetch('nonexistent');

		assert.ok(state.list.error);
		assert.ok(state.list.error_data);
	});

	test('handles missing fields gracefully', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({}));

		const state = new TableState();
		await state.fetch('accounts');

		assert.strictEqual(state.rows.length, 0);
		assert.strictEqual(state.columns.length, 0);
		assert.strictEqual(state.total, 0);
		assert.strictEqual(state.primary_key, null);
		// Absent `deletable` must fail closed — a server that doesn't report it
		// gets no delete affordance rather than an unguarded one.
		assert.strictEqual(state.deletable, false);
	});
});

describe('TableState pagination', () => {
	test('go_next advances offset by limit', () => {
		const state = new TableState();
		state.limit = 50;
		state.offset = 0;
		state.go_next();
		assert.strictEqual(state.offset, 50);
	});

	test('go_prev decreases offset by limit', () => {
		const state = new TableState();
		state.limit = 50;
		state.offset = 100;
		state.go_prev();
		assert.strictEqual(state.offset, 50);
	});

	test('go_prev does not go below 0', () => {
		const state = new TableState();
		state.limit = 50;
		state.offset = 20;
		state.go_prev();
		assert.strictEqual(state.offset, 0);
	});

	test('showing_start is 0 when total is 0', () => {
		const state = new TableState();
		state.total = 0;
		assert.strictEqual(state.showing_start, 0);
	});

	test('showing_start is offset + 1 when total > 0', () => {
		const state = new TableState();
		state.total = 100;
		state.offset = 50;
		assert.strictEqual(state.showing_start, 51);
	});

	test('showing_end is min of offset + rows.length and total', () => {
		const state = new TableState();
		state.total = 100;
		state.offset = 90;
		state.rows = Array.from({ length: 10 }, (_, i) => ({ id: String(i) }));
		assert.strictEqual(state.showing_end, 100);
	});

	test('has_prev is false at offset 0', () => {
		const state = new TableState();
		state.offset = 0;
		assert.strictEqual(state.has_prev, false);
	});

	test('has_prev is true when offset > 0', () => {
		const state = new TableState();
		state.offset = 50;
		assert.strictEqual(state.has_prev, true);
	});

	test('has_next is true when more rows exist', () => {
		const state = new TableState();
		state.offset = 0;
		state.limit = 50;
		state.total = 100;
		assert.strictEqual(state.has_next, true);
	});

	test('has_next is false on last page', () => {
		const state = new TableState();
		state.offset = 50;
		state.limit = 50;
		state.total = 100;
		assert.strictEqual(state.has_next, false);
	});
});

describe('TableState.delete_row', () => {
	test('returns false if no primary_key', async () => {
		const state = new TableState();
		state.primary_key = null;
		const result = await state.delete_row({ id: '1' });
		assert.strictEqual(result, false);
	});

	test('returns false when the table is excluded by policy', async () => {
		const state = new TableState();
		state.primary_key = 'id';
		state.deletable = false;
		assert.strictEqual(state.can_delete, false);
		const result = await state.delete_row({ id: '1' });
		assert.strictEqual(result, false);
		assert.strictEqual(fetch_mock.mock.calls.length, 0, 'no request fired for an excluded table');
	});

	test('returns false if pk value is null', async () => {
		const state = new TableState();
		state.primary_key = 'id';
		state.deletable = true;
		const result = await state.delete_row({ id: null });
		assert.strictEqual(result, false);
	});

	test('returns false if pk value is undefined', async () => {
		const state = new TableState();
		state.primary_key = 'id';
		state.deletable = true;
		const result = await state.delete_row({});
		assert.strictEqual(result, false);
	});

	test('removes row from local state on successful delete', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));

		const state = new TableState();
		state.table_name = 'accounts';
		state.primary_key = 'id';
		state.deletable = true;
		state.rows = [{ id: '1' }, { id: '2' }];
		state.total = 2;

		const result = await state.delete_row({ id: '1' });

		assert.strictEqual(result, true);
		assert.strictEqual(state.rows.length, 1);
		assert.strictEqual(state.rows[0]!.id, '2');
		assert.strictEqual(state.total, 1);
	});

	test('sets delete_error with the code, keeping the message for a log', async () => {
		fetch_mock.mockResolvedValueOnce(
			json_response({ error: 'foreign_key_violation', message: 'referenced by sessions' }, 409)
		);

		const state = new TableState();
		state.table_name = 'accounts';
		state.primary_key = 'id';
		state.deletable = true;
		state.rows = [{ id: '1' }];

		const result = await state.delete_row({ id: '1' });

		assert.strictEqual(result, false);
		assert.deepStrictEqual(state.delete_error, {
			kind: 'response',
			status: 409,
			code: 'foreign_key_violation',
			message: 'referenced by sessions'
		});
	});

	test('sets delete_error to the status when the body has neither message nor error', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ detail: 'something went wrong' }, 500));

		const state = new TableState();
		state.table_name = 'accounts';
		state.primary_key = 'id';
		state.deletable = true;
		state.rows = [{ id: '1' }];

		const result = await state.delete_row({ id: '1' });

		assert.strictEqual(result, false);
		assert.deepStrictEqual(state.delete_error, {
			kind: 'response',
			status: 500,
			code: null,
			message: null
		});
	});

	test('sets delete_error with the error code when no message', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'row_not_found' }, 404));

		const state = new TableState();
		state.table_name = 'accounts';
		state.primary_key = 'id';
		state.deletable = true;
		state.rows = [{ id: '1' }];

		const result = await state.delete_row({ id: '1' });

		assert.strictEqual(result, false);
		assert.deepStrictEqual(state.delete_error, {
			kind: 'response',
			status: 404,
			code: 'row_not_found',
			message: null
		});
	});

	test('sends DELETE to correct endpoint', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));

		const state = new TableState();
		state.table_name = 'accounts';
		state.primary_key = 'id';
		state.deletable = true;
		state.rows = [{ id: 'abc-123' }];

		await state.delete_row({ id: 'abc-123' });

		const url = fetch_mock.mock.calls[0]![0] as string;
		assert.ok(url.includes('/api/db/tables/accounts/rows/abc-123'));
		assert.strictEqual(fetch_mock.mock.calls[0]![1].method, 'DELETE');
	});

	test('encodes special characters in pk value for URL', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));

		const state = new TableState();
		state.table_name = 'items';
		state.primary_key = 'name';
		state.deletable = true;
		state.rows = [{ name: 'foo/bar baz' }];

		await state.delete_row({ name: 'foo/bar baz' });

		const url = fetch_mock.mock.calls[0]![0] as string;
		assert.ok(url.includes('/api/db/tables/items/rows/foo%2Fbar%20baz'));
	});

	test('clears deleting state after completion', async () => {
		fetch_mock.mockResolvedValueOnce(json_response({ ok: true }));

		const state = new TableState();
		state.table_name = 'accounts';
		state.primary_key = 'id';
		state.deletable = true;
		state.rows = [{ id: '1' }];

		await state.delete_row({ id: '1' });

		assert.strictEqual(state.deleting, null);
	});

	test('sets delete_error on network failure', async () => {
		fetch_mock.mockRejectedValueOnce(new TypeError('Network error'));

		const state = new TableState();
		state.table_name = 'accounts';
		state.primary_key = 'id';
		state.deletable = true;
		state.rows = [{ id: '1' }];

		const result = await state.delete_row({ id: '1' });

		assert.strictEqual(result, false);
		assert.deepStrictEqual(state.delete_error, { kind: 'connection', message: 'Network error' });
	});
});
