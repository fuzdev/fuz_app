// @vitest-environment jsdom

/**
 * Tests for `AdminInvitesState` — invite list, create, and per-row delete,
 * through the injected `AdminInvitesRpc` adapter.
 *
 * @module
 */

import { describe, test, assert, vi } from 'vitest';
import { create_deferred } from '@fuzdev/fuz_util/async.ts';

import { AdminInvitesState, type AdminInvitesRpc } from '#lib/ui/admin_invites_state.svelte.ts';
import type { InviteWithUsernamesJson } from '#lib/auth/invite_schema.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { request_error_code } from './async_test_helpers.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';

const invite_a = 'invite-a' as Uuid;
const invite_b = 'invite-b' as Uuid;

const make_invite = (
	id: Uuid,
	overrides: Partial<InviteWithUsernamesJson> = {}
): InviteWithUsernamesJson => ({
	id,
	email: null,
	username: null,
	claimed_by: null,
	claimed_at: null,
	created_at: '2026-01-01T00:00:00.000Z',
	created_by: null,
	created_by_username: null,
	claimed_by_username: null,
	...overrides
});

const make_rpc = (overrides: Partial<AdminInvitesRpc> = {}): AdminInvitesRpc => ({
	list: vi.fn().mockResolvedValue({ items: [], next_cursor: null }),
	create: vi.fn().mockResolvedValue({ ok: true, invite: make_invite(invite_a) }),
	delete: vi.fn().mockResolvedValue({ ok: true }),
	...overrides
});

describe('AdminInvitesState.fetch', () => {
	test('populates invites and the derived counts', async () => {
		const rpc = make_rpc({
			list: vi.fn().mockResolvedValue({
				items: [
					make_invite(invite_a),
					make_invite(invite_b, { claimed_at: '2026-01-02T00:00:00.000Z' })
				],
				next_cursor: null
			})
		});
		const state = new AdminInvitesState({ get_rpc: () => rpc });
		await state.pages.fetch();

		assert.strictEqual(state.invite_count, 2);
		assert.strictEqual(state.unclaimed_count, 1);
		assert.isTrue(state.pages.list.succeeded);
	});

	test('surfaces a failure on list', async () => {
		const rpc = make_rpc({ list: vi.fn().mockRejectedValue(rpc_error('forbidden')) });
		const state = new AdminInvitesState({ get_rpc: () => rpc });
		await state.pages.fetch();

		assert.strictEqual(request_error_code(state.pages.list.error), 'forbidden');
		assert.deepStrictEqual(state.pages.items, []);
	});
});

const CURSOR_A = 'v1.invite_cd.2.0b1e9c3a-5d7f-4e21-9a6b-3c8d2f4e5a10';

describe('AdminInvitesState.fetch_more', () => {
	test('appends the next page and follows its cursor to the last', async () => {
		const list = vi
			.fn()
			.mockResolvedValueOnce({ items: [make_invite(invite_a)], next_cursor: CURSOR_A })
			.mockResolvedValueOnce({ items: [make_invite(invite_b)], next_cursor: null });
		const rpc = make_rpc({ list });
		const state = new AdminInvitesState({ get_rpc: () => rpc });

		await state.pages.fetch();
		assert.isTrue(state.pages.has_more);
		await state.pages.fetch_more();

		assert.deepStrictEqual(list.mock.calls, [[], [{ cursor: CURSOR_A }]]);
		assert.deepStrictEqual(
			state.pages.items.map((i) => i.id),
			[invite_a, invite_b]
		);
		assert.isFalse(state.pages.has_more);
		await state.pages.fetch_more();
		assert.strictEqual(list.mock.calls.length, 2, 'no page past the last');
	});

	test('a refetch drops a page in flight, so it never appends to the new first page', async () => {
		const more = create_deferred<{ items: Array<InviteWithUsernamesJson>; next_cursor: null }>();
		const list = vi
			.fn()
			.mockResolvedValueOnce({ items: [make_invite(invite_a)], next_cursor: CURSOR_A })
			.mockReturnValueOnce(more.promise)
			.mockResolvedValueOnce({ items: [make_invite(invite_a)], next_cursor: CURSOR_A });
		const rpc = make_rpc({ list });
		const state = new AdminInvitesState({ get_rpc: () => rpc });

		await state.pages.fetch();
		const pending = state.pages.fetch_more();
		await state.pages.fetch();
		more.resolve({ items: [make_invite(invite_b)], next_cursor: null });
		await pending;

		assert.deepStrictEqual(
			state.pages.items.map((i) => i.id),
			[invite_a]
		);
		assert.strictEqual(state.pages.next_cursor, CURSOR_A);
	});

	test('surfaces a failure on the more slot, keeping the loaded pages', async () => {
		const list = vi
			.fn()
			.mockResolvedValueOnce({ items: [make_invite(invite_a)], next_cursor: CURSOR_A })
			.mockRejectedValueOnce(rpc_error('rate_limited', JSONRPC_ERROR_CODES.rate_limited));
		const rpc = make_rpc({ list });
		const state = new AdminInvitesState({ get_rpc: () => rpc });

		await state.pages.fetch();
		await state.pages.fetch_more();

		assert.strictEqual(request_error_code(state.pages.more.error), 'rate_limited');
		assert.strictEqual(state.invite_count, 1);
		assert.strictEqual(state.pages.next_cursor, CURSOR_A, 'a retry asks for the same page');
	});
});

describe('AdminInvitesState.submit_create', () => {
	test('sends nulls for omitted fields, refetches, and returns true', async () => {
		const rpc = make_rpc();
		const state = new AdminInvitesState({ get_rpc: () => rpc });

		const created = await state.submit_create('a@example.com');

		assert.isTrue(created);
		assert.deepStrictEqual(vi.mocked(rpc.create).mock.calls[0]?.[0], {
			email: 'a@example.com',
			username: null
		});
		assert.strictEqual(vi.mocked(rpc.list).mock.calls.length, 1, 'refetches after create');
	});

	test('a refused create returns false, keeps the error, and skips the refetch', async () => {
		const rpc = make_rpc({ create: vi.fn().mockRejectedValue(rpc_error('invite_duplicate')) });
		const state = new AdminInvitesState({ get_rpc: () => rpc });

		const created = await state.submit_create(undefined, 'alice');

		assert.isFalse(created);
		assert.strictEqual(request_error_code(state.create.error), 'invite_duplicate');
		assert.strictEqual(vi.mocked(rpc.list).mock.calls.length, 0);
	});
});

describe('AdminInvitesState.submit_delete', () => {
	test('deletes by invite_id and drops the row, keeping the loaded pages', async () => {
		const list = vi
			.fn()
			.mockResolvedValueOnce({ items: [make_invite(invite_a)], next_cursor: CURSOR_A })
			.mockResolvedValueOnce({ items: [make_invite(invite_b)], next_cursor: null });
		const rpc = make_rpc({ list });
		const state = new AdminInvitesState({ get_rpc: () => rpc });
		await state.pages.fetch();
		await state.pages.fetch_more();

		await state.submit_delete(invite_a);

		assert.deepStrictEqual(vi.mocked(rpc.delete).mock.calls[0]?.[0], { invite_id: invite_a });
		assert.isTrue(state.remove.succeeded(invite_a));
		assert.deepStrictEqual(
			state.pages.items.map((i) => i.id),
			[invite_b]
		);
		assert.strictEqual(list.mock.calls.length, 2, 'no reload');
	});

	test('a reload clears a failed load-more', async () => {
		const list = vi
			.fn()
			.mockResolvedValueOnce({ items: [make_invite(invite_a)], next_cursor: CURSOR_A })
			.mockRejectedValueOnce(rpc_error('rate_limited', JSONRPC_ERROR_CODES.rate_limited))
			.mockResolvedValueOnce({ items: [make_invite(invite_a)], next_cursor: CURSOR_A });
		const state = new AdminInvitesState({ get_rpc: () => make_rpc({ list }) });
		await state.pages.fetch();
		await state.pages.fetch_more();
		assert.strictEqual(request_error_code(state.pages.more.error), 'rate_limited');

		await state.pages.fetch();

		assert.isNull(state.pages.more.error);
	});

	test('a failure stays on its own row and skips the refetch', async () => {
		const rpc = make_rpc({
			delete: vi.fn(async ({ invite_id }: { invite_id: Uuid }) => {
				if (invite_id === invite_a) throw rpc_error('invite_not_found');
				return { ok: true as const };
			})
		});
		const state = new AdminInvitesState({ get_rpc: () => rpc });

		await state.submit_delete(invite_a);
		assert.strictEqual(request_error_code(state.remove.error(invite_a)), 'invite_not_found');
		assert.strictEqual(vi.mocked(rpc.list).mock.calls.length, 0);

		await state.submit_delete(invite_b);
		assert.strictEqual(
			request_error_code(state.remove.error(invite_a)),
			'invite_not_found',
			'row a keeps its error'
		);
		assert.isNull(state.remove.error(invite_b));
	});

	test('concurrent deletes on different rows do not abort each other', async () => {
		const pending_a = create_deferred<{ ok: true }>();
		const rpc = make_rpc({
			delete: vi.fn(({ invite_id }: { invite_id: Uuid }) =>
				invite_id === invite_a ? pending_a.promise : Promise.resolve({ ok: true as const })
			)
		});
		const state = new AdminInvitesState({ get_rpc: () => rpc });

		const delete_a = state.submit_delete(invite_a);
		assert.isTrue(state.remove.loading(invite_a));
		await state.submit_delete(invite_b);
		assert.isTrue(state.remove.loading(invite_a), 'row a is still in flight');

		pending_a.resolve({ ok: true });
		await delete_a;
		assert.isTrue(state.remove.succeeded(invite_a));
		assert.isTrue(state.remove.succeeded(invite_b));
	});
});
