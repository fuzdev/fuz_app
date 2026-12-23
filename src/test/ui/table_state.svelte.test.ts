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
		assert.ok(state.list.error_data);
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

describe('TableState switching tables', () => {
	const page = (rows: Array<Record<string, unknown>>, primary_key: string): Response =>
		json_response({
			columns: [{ name: primary_key, type: 'text' }],
			rows,
			total: rows.length,
			primary_key,
			deletable: true
		});
	const accounts = (): Response => page([{ id: 'acct1' }], 'id');
	const posts = (): Response => page([{ slug: 'post1' }, { slug: 'post2' }], 'slug');

	test('a superseded answer that lands last changes nothing', async () => {
		let answer_accounts!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise((resolve) => (answer_accounts = resolve)));
		fetch_mock.mockResolvedValueOnce(posts());

		const state = new TableState();
		const first = state.fetch('accounts');
		await state.fetch('posts');
		answer_accounts(accounts());
		await first;

		assert.strictEqual(state.table_name, 'posts');
		assert.deepStrictEqual(state.rows, [{ slug: 'post1' }, { slug: 'post2' }]);
		assert.strictEqual(state.primary_key, 'slug');
		assert.strictEqual(state.total, 2);
	});

	test("the old table's rows are gone while the new table loads, and can't be deleted", async () => {
		fetch_mock.mockResolvedValueOnce(accounts());
		const state = new TableState();
		await state.fetch('accounts');
		const [row] = state.rows;

		let answer_posts!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise((resolve) => (answer_posts = resolve)));
		const loading = state.fetch('posts');
		assert.deepStrictEqual(state.rows, []);
		assert.strictEqual(state.total, 0);
		assert.strictEqual(state.can_delete, false);
		assert.strictEqual(await state.delete_row(row!), false);
		assert.strictEqual(fetch_mock.mock.calls.length, 2, 'no DELETE was sent');

		answer_posts(posts());
		await loading;
		assert.strictEqual(state.rows.length, 2);
		assert.strictEqual(state.can_delete, true);
	});

	test("a failed load leaves none of the old table's rows", async () => {
		fetch_mock.mockResolvedValueOnce(accounts());
		fetch_mock.mockResolvedValueOnce(json_response({ error: 'table_not_found' }, 404));
		const state = new TableState();
		await state.fetch('accounts');
		await state.fetch('posts');

		assert.deepStrictEqual(state.rows, []);
		assert.strictEqual(state.can_delete, false);
	});

	test('another page of the same table keeps its rows while it loads', async () => {
		fetch_mock.mockResolvedValueOnce(accounts());
		const state = new TableState();
		await state.fetch('accounts');
		fetch_mock.mockResolvedValueOnce(page([{ id: 'acct2' }], 'id'));
		const loading = state.fetch('accounts', 1);
		assert.deepStrictEqual(state.rows, [{ id: 'acct1' }]);
		await loading;
		assert.deepStrictEqual(state.rows, [{ id: 'acct2' }]);
	});

	test('a delete that settles after a switch leaves the new table alone', async () => {
		fetch_mock.mockResolvedValueOnce(page([{ id: 'same' }], 'id'));
		const state = new TableState();
		await state.fetch('accounts');

		let answer_delete!: (response: Response) => void;
		fetch_mock.mockReturnValueOnce(new Promise((resolve) => (answer_delete = resolve)));
		const deleting = state.delete_row(state.rows[0]!);
		fetch_mock.mockResolvedValueOnce(page([{ id: 'same' }], 'id'));
		await state.fetch('posts');
		answer_delete(json_response({ ok: true }));

		assert.strictEqual(await deleting, true);
		assert.deepStrictEqual(state.rows, [{ id: 'same' }]);
		assert.strictEqual(state.total, 1);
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

	test('a refetch that answers during the delete counts the row out once', async () => {
		const page = (rows: Array<Record<string, unknown>>): Response =>
			json_response({ columns: [], rows, total: rows.length, primary_key: 'id', deletable: true });
		fetch_mock.mockResolvedValueOnce(page([{ id: '1' }, { id: '2' }]));
		const state = new TableState();
		await state.fetch('accounts');

		const deleted = Promise.withResolvers<Response>();
		fetch_mock.mockReturnValueOnce(deleted.promise);
		const deleting = state.delete_row(state.rows[0]!);
		// the server has deleted the row, but its answer is still on the way
		fetch_mock.mockResolvedValueOnce(page([{ id: '2' }]));
		await state.fetch('accounts');
		deleted.resolve(json_response({ ok: true }));

		assert.isTrue(await deleting);
		assert.deepStrictEqual(state.rows, [{ id: '2' }]);
		assert.strictEqual(state.total, 1);
		assert.strictEqual(state.showing_end, 1);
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
