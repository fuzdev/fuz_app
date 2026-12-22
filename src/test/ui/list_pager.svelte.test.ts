// @vitest-environment jsdom

/**
 * Tests for `ListPager` — the first page, the pages after it, a reload
 * superseding a page in flight, and rows dropped in place.
 *
 * @module
 */

import { describe, test, assert, vi } from 'vitest';
import { create_deferred } from '@fuzdev/fuz_util/async.ts';

import { ListPager } from '#lib/ui/list_pager.svelte.ts';
import type { ListPage } from '#lib/db/list_page.ts';
import { request_error_code } from './async_test_helpers.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';

const CURSOR = 'v1.gizmo_cd.2.0b1e9c3a-5d7f-4e21-9a6b-3c8d2f4e5a10';

const page = (items: Array<number>, next_cursor: string | null = null): ListPage<number> => ({
	items,
	next_cursor
});

describe('ListPager', () => {
	test('loads the first page, then each page its cursor names, to the last', async () => {
		const fetch_page = vi
			.fn()
			.mockResolvedValueOnce(page([3, 2], CURSOR))
			.mockResolvedValueOnce(page([1]));
		const pager = new ListPager<number>({ fetch_page });

		await pager.fetch();
		assert.deepStrictEqual(pager.items, [3, 2]);
		assert.isTrue(pager.has_more);
		await pager.fetch_more();

		assert.deepStrictEqual(
			fetch_page.mock.calls.map(([cursor]) => cursor),
			[null, CURSOR]
		);
		assert.deepStrictEqual(pager.items, [3, 2, 1]);
		assert.isFalse(pager.has_more);
		await pager.fetch_more();
		assert.strictEqual(fetch_page.mock.calls.length, 2, 'no page past the last');
	});

	test('a reload drops a page in flight and clears a failed one', async () => {
		const more = create_deferred<ListPage<number>>();
		const fetch_page = vi
			.fn()
			.mockResolvedValueOnce(page([3], CURSOR))
			.mockRejectedValueOnce(rpc_error('rate_limited', JSONRPC_ERROR_CODES.rate_limited))
			.mockReturnValueOnce(more.promise)
			.mockResolvedValueOnce(page([3], CURSOR));
		const pager = new ListPager<number>({ fetch_page });

		await pager.fetch();
		await pager.fetch_more();
		assert.strictEqual(request_error_code(pager.more.error), 'rate_limited');
		assert.strictEqual(pager.next_cursor, CURSOR, 'a retry asks for the same page');

		const pending = pager.fetch_more();
		await pager.fetch();
		more.resolve(page([2]));
		await pending;

		assert.deepStrictEqual(pager.items, [3]);
		assert.isNull(pager.more.error);
	});

	test('fetch_more waits out a first page that is loading', async () => {
		const first = create_deferred<ListPage<number>>();
		const fetch_page = vi.fn().mockReturnValueOnce(first.promise);
		const pager = new ListPager<number>({ fetch_page });
		pager.next_cursor = CURSOR;

		const loading = pager.fetch();
		await pager.fetch_more();
		assert.strictEqual(fetch_page.mock.calls.length, 1, 'no page asked for mid-reload');
		first.resolve(page([1]));
		await loading;
	});

	test('remove drops rows and keeps the cursor', async () => {
		const pager = new ListPager<number>({
			fetch_page: vi.fn().mockResolvedValueOnce(page([3, 2, 1], CURSOR))
		});
		await pager.fetch();

		pager.remove((n) => n === 2);

		assert.deepStrictEqual(pager.items, [3, 1]);
		assert.strictEqual(pager.next_cursor, CURSOR);
	});
});
