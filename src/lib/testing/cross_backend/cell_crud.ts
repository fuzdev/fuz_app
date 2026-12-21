import '../assert_dev_env.ts';

/**
 * Dedicated stateful cell-CRUD parity suite for the cross-backend harness.
 *
 * The generic `describe_rpc_round_trip_tests` can't cover cells: the verbs
 * are stateful (update / delete / get-by-id need a real cell id threaded
 * from a prior create) and `cell_get`'s input has a top-level `check`.
 * So cells stay off the standard declared surface (`create_spine_surface_spec`)
 * — exactly like ws / sse — and this suite plus its sibling
 * `describe_cell_relations_cross_tests` (grant / field / member / clone / audit)
 * are the cell validators. This one gates on `capabilities.cell_crud`; it runs
 * against any backend that live-mounts the cell surface (the TS spine binary,
 * the in-process Hono app, and the Rust `testing_spine_stub`).
 *
 * Drives the full lifecycle (create → get → update → delete → list, threading
 * the created id) plus the authz matrix the wire contract guarantees. Every
 * success response is parsed against the verb's declared **output** schema
 * (`CellCreateOutput` / `CellGetOutput` / …), so a TS↔Rust envelope drift —
 * not just a `CellJson` field drift — fails the suite:
 *
 * - owner does full CRUD; responses match the output schemas exactly;
 * - anon sees `public` cells only — `private` is 404 (existence not leaked);
 * - a non-owner non-admin editing / reading / deleting another's private cell
 *   gets 404 (IDOR mask), never 403;
 * - admin reaches any cell;
 * - `cell_list` pages by cursor, and a page is visible rows: a newer run of
 *   cells the caller can't see never crowds the visible ones out, for a
 *   non-owner and for anon, and an admin's pages tile every row in each order;
 *   a row added between two fetches shifts no page, an edit moves a cell to
 *   the front of `updated_at`, and a cursor of another order or another verb
 *   is `cursor_invalid`;
 * - an `ids` batch at its cap answers every live, viewable id with no cursor,
 *   and a page field beside it is `cell_list_ids_unpaged`; `parent_id` lists
 *   the viewable children of one cell;
 * - `updated_by` is `null` below edit and `grant_count` below manage, on
 *   `cell_get` and `cell_list` alike, for an owner, an admin, a viewer,
 *   anonymous, and an editor by grant (with `cell_relations`);
 * - an account-grain caller (a multi-actor account naming no actor) is
 *   refused `created_by` and `shared_with` (with `setup_test_multi_actor`);
 * - duplicate active `path` → 409 (`cell_path_taken`);
 * - `path` write by a non-admin → 403 (`cell_path_admin_only`), on both create
 *   and update (even by the owner);
 * - `cell_get` with neither `id` nor `path` → `invalid_params`;
 * - null-auth `cell_list` with `created_by` → `invalid_params`;
 * - a denied caller (non-editor update / non-admin path create) carrying a
 *   `kind` inside `data` still gets the authz error (404 / 403), never the
 *   kind error — authz runs before the input-shape checks, on both spines;
 * - an empty-string `kind` is rejected on create (`cell_kind_empty`) and is
 *   accepted as a list filter that matches nothing;
 * - a `kind` of exactly `CELL_KIND_LENGTH_MAX` UTF-16 code units is stored
 *   whole, and one unit past it is `invalid_params` on create and as a list
 *   filter;
 * - a `data` that is no `CellData` — not an object, or a `label` / `summary`
 *   that is no string — is 400 `invalid_params` with the generic message and
 *   no reason on `cell_create`, `cell_update` and (with
 *   `capabilities.cell_relations`) `cell_clone`'s `with_data_patch`, ahead of
 *   every cell check (a missing or hidden cell refuses it the same way, never
 *   with the 404 mask), and writes no cell.
 *
 * The visibility-manage-tier 403 (`cell_visibility_manage_only`) needs a
 * non-owner editor, which only a `cell_grant` can produce, so it lives in
 * `describe_cell_relations_cross_tests` alongside the grant verbs rather than
 * here.
 *
 * @module
 */

import { describe, assert } from 'vitest';
import { is } from '@fuzdev/fuz_schema/schema.ts';

import { jsonrpc_error_messages } from '../../http/jsonrpc_errors.ts';
import { WireIssue } from '../../schema_issues.ts';

import {
	CELL_LIST_LIMIT_DEFAULT,
	CELL_LIST_LIMIT_MAX,
	ERROR_CELL_LIST_CREATED_BY_REQUIRES_AUTH,
	ERROR_CELL_LIST_IDS_UNPAGED,
	ERROR_CELL_LIST_SHARED_WITH_REQUIRES_AUTH,
	CellCreateOutput,
	CellDeleteOutput,
	CellGetOutput,
	CellListOutput,
	CellUpdateOutput
} from '../../auth/cell_action_specs.ts';
import { CELL_KIND_LENGTH_MAX } from '../../auth/cell_json_schema.ts';
import { CellGrantCreateOutput } from '../../auth/cell_grant_action_specs.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call, error_reason, expect_output, type RpcResult } from './cross_rpc.ts';
import { assert_iso8601_seconds, assert_iso8601_seconds_nullable } from './wire_shapes.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions, SetupTest } from './setup.ts';
import { ERROR_CURSOR_INVALID } from '../../http/error_schemas.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';

/**
 * `data` values that are no `CellData` — not an object, or an object whose
 * `label` / `summary` is no string. Twin of the Rust spine's mistyped-data
 * table in its cell authz tests.
 */
const MISTYPED_CELL_DATA: ReadonlyArray<unknown> = [
	'not_an_object',
	42,
	true,
	[1],
	{ label: 123 },
	{ label: null },
	{ summary: {} },
	{ summary: false }
];

/** The message every schema refusal answers, naming no field. */
const INVALID_PARAMS_MESSAGE = jsonrpc_error_messages.invalid_params().message;

/**
 * Assert `r` is a schema refusal: 400 `invalid_params` with the generic
 * message and no `data`, save the issues a TS spine adds under DEV alone —
 * an array of `WireIssue`s, and never a `reason`.
 */
const assert_schema_refusal = (r: RpcResult, label: string): void => {
	const detail = `${label}: got ${r.status} ${JSON.stringify(r.error ?? r.result)}`;
	assert.strictEqual(r.status, 400, detail);
	const { error } = r;
	assert.ok(error, detail);
	assert.strictEqual(error.code, -32602, detail);
	assert.strictEqual(error.message, INVALID_PARAMS_MESSAGE, detail);
	const { data } = error;
	if (data === undefined) return;
	assert.ok(
		typeof data === 'object' && data !== null && Object.keys(data).join() === 'issues',
		`${detail} — data beyond the DEV-only issues`
	);
	const { issues } = data as { issues: unknown };
	assert.ok(Array.isArray(issues), `${detail} — DEV-only issues that are no array`);
	for (const issue of issues as Array<unknown>) {
		assert.ok(is(WireIssue, issue), `${detail} — a DEV-only issue that is no WireIssue`);
	}
};

/**
 * Assert `r` is the IDOR mask: 404 with reason `cell_not_found` — the
 * well-typed control beside a schema refusal of the same call.
 */
const assert_cell_not_found = (r: RpcResult, label: string): void => {
	const detail = `${label}: got ${r.status} ${JSON.stringify(r.error ?? r.result)}`;
	assert.strictEqual(r.status, 404, detail);
	assert.strictEqual(error_reason(r), 'cell_not_found', detail);
};

/** Options for `describe_cell_crud_cross_tests`. */
export interface CellCrudCrossSuiteOptions extends RpcPathCapabilityGatedCrossSuiteOptions {
	/**
	 * A fixture whose keeper account holds a second actor, for the
	 * account-grain `cell_list` refusals; the case is skipped without it.
	 */
	readonly setup_test_multi_actor?: SetupTest;
}

export const describe_cell_crud_cross_tests = (options: CellCrudCrossSuiteOptions): void => {
	const { setup_test, setup_test_multi_actor, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	describe('cell CRUD parity', () => {
		test_if(
			requires(capabilities, ['cell_crud']),
			'owner lifecycle: create → get → update → delete → list',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_owner' });
				const t = fixture.fresh_transport();
				const owner_headers = owner.create_session_headers();

				// create — default visibility, owner-stamped, no grants
				const created = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: { label: 'hi' } },
						owner_headers
					),
					CellCreateOutput
				);
				assert.strictEqual(created.cell.visibility, 'private');
				assert.strictEqual(created.cell.created_by, owner.actor.id);
				assert.strictEqual(created.cell.updated_by, null);
				assert.strictEqual(created.cell.grant_count, 0);
				// Byte-shape gate: `CellJson`'s `Timestamp` accepts a millisecond
				// stamp too, so `expect_output` alone can't tell the two spines
				// apart on the timestamp columns.
				assert_iso8601_seconds(created.cell.created_at, 'cell_create.created_at');
				assert_iso8601_seconds_nullable(created.cell.updated_at, 'cell_create.updated_at');
				assert_iso8601_seconds_nullable(created.cell.deleted_at, 'cell_create.deleted_at');
				const cell_id = created.cell.id;

				// get by id — full CellGetOutput envelope; relations empty in the first cut
				const got = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_get', { id: cell_id }, owner_headers),
					CellGetOutput
				);
				assert.strictEqual(got.cell.id, cell_id);
				assert.deepStrictEqual(got.fields, []);
				assert.deepStrictEqual(got.members, []);
				assert.strictEqual(got.fields_truncated, false);
				assert.strictEqual(got.members_truncated, false);
				assert.strictEqual(got.can_edit, true);
				assert.strictEqual(got.can_grant, true); // owner is manage-tier
				assert_iso8601_seconds(got.cell.created_at, 'cell_get.created_at');
				assert_iso8601_seconds_nullable(got.cell.updated_at, 'cell_get.updated_at');

				// update data + flip to public (owner is manage-tier, so visibility write is allowed)
				const updated = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id, data: { label: 'hi2' }, visibility: 'public' },
						owner_headers
					),
					CellUpdateOutput
				);
				assert.strictEqual(updated.cell.visibility, 'public');
				assert.strictEqual(updated.cell.updated_by, owner.actor.id);
				assert_iso8601_seconds(updated.cell.updated_at, 'cell_update.updated_at');

				// list includes it
				const listed = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_list', {}, owner_headers),
					CellListOutput
				);
				assert.ok(
					listed.items.some((c) => c.id === cell_id),
					'owner cell_list omitted the cell'
				);

				// delete → subsequent get is 404
				const deleted = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_delete', { cell_id }, owner_headers),
					CellDeleteOutput
				);
				assert.strictEqual(deleted.deleted, true);
				const gone = await cross_rpc_call(t, rpc_path, 'cell_get', { id: cell_id }, owner_headers);
				assert.ok(!gone.ok, 'deleted cell still readable');
				assert.strictEqual(error_reason(gone), 'cell_not_found');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'refs are deduped and lexicographically sorted (deterministic, cross-impl-identical)',
			async () => {
				const fixture = await setup_test();
				const t = fixture.fresh_transport();
				// The keeper — a global admin, whom ref admission doesn't gate — so
				// fabricated hashes nobody holds are writable refs (a non-admin
				// writing them is `cell_ref_not_held`, the admission suite's
				// subject), and the case runs on backends without the fact chain.
				const owner_headers = fixture.create_session_headers();

				// Three valid distinct fact hashes that sort a < b < c, embedded in
				// `data` in a deliberately unsorted, nested, duplicated order. Both
				// spines must derive `refs` as the sorted [a, b, c] regardless of
				// traversal order or `HashSet` iteration — the byte-identical
				// cross-backend contract (Rust `extract_refs` ↔ TS `derive_cell_refs`).
				const ref_a = `blake3:${'a'.repeat(64)}`;
				const ref_b = `blake3:${'b'.repeat(64)}`;
				const ref_c = `blake3:${'c'.repeat(64)}`;
				const sorted = [ref_a, ref_b, ref_c];

				const created = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{
							kind: 'note',
							data: { cover: ref_c, nested: { attachments: [ref_b, ref_a, ref_b] } }
						},
						owner_headers
					),
					CellCreateOutput
				);
				assert.deepStrictEqual(created.cell.refs, sorted, 'create did not return sorted refs');

				// Read it back — the stored column round-trips sorted too.
				const got = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_get', { id: created.cell.id }, owner_headers),
					CellGetOutput
				);
				assert.deepStrictEqual(got.cell.refs, sorted, 'get did not return sorted refs');

				// Update reorders the embedded refs — the new column is still sorted.
				const updated = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id: created.cell.id, data: { refs: [ref_b, ref_c, ref_a] } },
						owner_headers
					),
					CellUpdateOutput
				);
				assert.deepStrictEqual(updated.cell.refs, sorted, 'update did not return sorted refs');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'anon sees public cells only; private is 404',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_anon_owner' });
				const owner_headers = owner.create_session_headers();
				const authed = fixture.fresh_transport();

				const priv = expect_output(
					await cross_rpc_call(
						authed,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: {}, visibility: 'private' },
						owner_headers
					),
					CellCreateOutput
				).cell;
				const pub = expect_output(
					await cross_rpc_call(
						authed,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: {}, visibility: 'public' },
						owner_headers
					),
					CellCreateOutput
				).cell;

				const anon = fixture.fresh_transport({ origin: null });
				const anon_pub = await cross_rpc_call(anon, rpc_path, 'cell_get', { id: pub.id }, {});
				assert.ok(
					anon_pub.ok,
					`anon could not read public cell: ${JSON.stringify(anon_pub.error)}`
				);

				const anon_priv = await cross_rpc_call(anon, rpc_path, 'cell_get', { id: priv.id }, {});
				assert.ok(!anon_priv.ok, 'anon read a private cell');
				assert.strictEqual(error_reason(anon_priv), 'cell_not_found');

				const anon_list = expect_output(
					await cross_rpc_call(anon, rpc_path, 'cell_list', {}, {}),
					CellListOutput
				);
				const anon_ids = anon_list.items.map((c) => c.id);
				assert.ok(anon_ids.includes(pub.id), 'anon list missing public cell');
				assert.ok(!anon_ids.includes(priv.id), 'anon list leaked private cell');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_list {ids: []} matches no cell, not every visible one',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_empty_ids_owner' });
				const headers = owner.create_session_headers();
				const t = fixture.fresh_transport();
				const cell = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, headers),
					CellCreateOutput
				).cell;

				// control: the cell is visible to its owner unfiltered
				const all = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_list', {}, headers),
					CellListOutput
				);
				assert.ok(
					all.items.some((c) => c.id === cell.id),
					'the owner must see the cell unfiltered'
				);

				// an empty id list names no cell: an empty page, never the unfiltered one
				const none = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_list', { ids: [] }, headers),
					CellListOutput
				);
				assert.deepStrictEqual(none.items, [], '`ids: []` must match nothing');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'non-owner edit/read/delete of a private cell → 404 (IDOR mask)',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_idor_owner' });
				const other = await fixture.create_account({ username: 'cell_idor_other' });
				const t = fixture.fresh_transport();

				const priv = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: {} },
						owner.create_session_headers()
					),
					CellCreateOutput
				).cell;
				const other_headers = other.create_session_headers();

				const read = await cross_rpc_call(t, rpc_path, 'cell_get', { id: priv.id }, other_headers);
				assert.strictEqual(error_reason(read), 'cell_not_found');

				const edit = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: priv.id, data: { label: 'x' } },
					other_headers
				);
				assert.ok(!edit.ok, 'non-owner edited a private cell');
				assert.strictEqual(error_reason(edit), 'cell_not_found');

				const del = await cross_rpc_call(
					t,
					rpc_path,
					'cell_delete',
					{ cell_id: priv.id },
					other_headers
				);
				assert.ok(!del.ok, 'non-owner deleted a private cell');
				assert.strictEqual(error_reason(del), 'cell_not_found');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'admin (keeper) reaches another actor’s private cell',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_admin_owner' });
				const t = fixture.fresh_transport();
				const priv = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: {} },
						owner.create_session_headers()
					),
					CellCreateOutput
				).cell;
				// `fixture` is the bootstrapped keeper (holds ROLE_ADMIN).
				const admin_read = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_get',
						{ id: priv.id },
						fixture.create_session_headers()
					),
					CellGetOutput
				);
				assert.strictEqual(admin_read.cell.id, priv.id);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'duplicate active path → 409 conflict',
			async () => {
				const fixture = await setup_test();
				const t = fixture.fresh_transport();
				// `path` writes are admin-only; the keeper is admin.
				const admin_headers = fixture.create_session_headers();
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: {}, path: 'parity/dup' },
						admin_headers
					),
					CellCreateOutput
				);
				const dup = await cross_rpc_call(
					t,
					rpc_path,
					'cell_create',
					{ kind: 'note', data: {}, path: 'parity/dup' },
					admin_headers
				);
				assert.ok(!dup.ok, 'duplicate path was accepted');
				assert.strictEqual(error_reason(dup), 'cell_path_taken');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'path write by non-admin → 403 (create and update)',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_path_owner' });
				const t = fixture.fresh_transport();
				const owner_headers = owner.create_session_headers();

				const create_with_path = await cross_rpc_call(
					t,
					rpc_path,
					'cell_create',
					{ kind: 'note', data: {}, path: 'parity/forbidden' },
					owner_headers
				);
				assert.ok(!create_with_path.ok, 'non-admin set a path on create');
				assert.strictEqual(error_reason(create_with_path), 'cell_path_admin_only');

				// Even owning the cell, a non-admin cannot write `path` on update.
				const owned = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: {} },
						owner_headers
					),
					CellCreateOutput
				).cell;
				const update_path = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: owned.id, path: 'parity/owned' },
					owner_headers
				);
				assert.ok(!update_path.ok, 'non-admin set a path on update');
				assert.strictEqual(error_reason(update_path), 'cell_path_admin_only');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_list pages by cursor; hidden rows never crowd visible ones out of a page',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_page_owner' });
				const other = await fixture.create_account({ username: 'cell_page_other' });
				const viewer = await fixture.create_account({ username: 'cell_page_viewer' });
				const t = fixture.fresh_transport();
				const kind = 'page_probe';
				const create = async (
					headers: Record<string, string>,
					visibility: 'public' | 'private'
				): Promise<string> =>
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_create',
							{ kind, data: {}, visibility },
							headers
						),
						CellCreateOutput
					).cell.id;
				const owner_h = owner.create_session_headers();
				const other_h = other.create_session_headers();
				// oldest first: the visible rows, then a newer run of hidden ones —
				// two owners' private cells — longer than a page, so the newest
				// `limit` rows are all hidden from the viewer
				const visible: Array<string> = [];
				for (let i = 0; i < 5; i++) {
					visible.push(await create(i % 2 === 0 ? owner_h : other_h, 'public'));
				}
				const hidden: Array<string> = [];
				for (let i = 0; i < 6; i++) {
					hidden.push(await create(i % 2 === 0 ? owner_h : other_h, 'private'));
				}
				const limit = 3;
				const page = async (
					transport: FetchTransport,
					headers: Record<string, string>,
					params: Record<string, unknown>
				): Promise<{ ids: Array<string>; next_cursor: string | null }> => {
					const out = expect_output(
						await cross_rpc_call(transport, rpc_path, 'cell_list', { kind, ...params }, headers),
						CellListOutput
					);
					return { ids: out.items.map((c) => c.id), next_cursor: out.next_cursor };
				};
				/** Every page from the first, following `next_cursor` to the end. */
				const all_pages = async (
					transport: FetchTransport,
					headers: Record<string, string>,
					params: Record<string, unknown>
				): Promise<Array<Array<string>>> => {
					const pages: Array<Array<string>> = [];
					let cursor: string | null = null;
					do {
						const next = await page(transport, headers, { ...params, cursor });
						pages.push(next.ids);
						cursor = next.next_cursor;
						assert.ok(pages.length <= 20, 'paging never ends');
					} while (cursor !== null);
					return pages;
				};
				// newest first (the default order), so the visible rows, newest first
				const visible_desc = [...visible].reverse();

				for (const [label, transport, headers] of [
					['a non-owner viewer', t, viewer.create_session_headers()],
					['anon', fixture.fresh_transport({ origin: null }), {}]
				] as const) {
					const pages = await all_pages(transport, headers, { limit });
					assert.deepStrictEqual(
						pages,
						[visible_desc.slice(0, limit), visible_desc.slice(limit)],
						`${label}: the newest visible rows full to limit, then the rest, then no cursor`
					);
					for (const id of pages.flat()) {
						assert.ok(!hidden.includes(id), `${label}: a page leaked a hidden row`);
					}
				}

				// an admin sees every row, paged the same way, in each order
				const admin_h = fixture.create_session_headers();
				const all_asc = [...visible, ...hidden];
				const all_desc = [...all_asc].reverse();
				for (const [order, expected] of [
					[{}, all_desc],
					[{ order_direction: 'asc' }, all_asc],
					[{ order_by: 'updated_at' }, all_desc],
					[{ order_by: 'updated_at', order_direction: 'asc' }, all_asc]
				] as const) {
					const pages = await all_pages(t, admin_h, { limit: 4, ...order });
					assert.ok(
						pages.every((p) => p.length <= 4),
						`admin pages exceed limit under ${JSON.stringify(order)}`
					);
					assert.deepStrictEqual(
						pages.flat(),
						expected,
						`admin pages tile the whole list in order under ${JSON.stringify(order)}`
					);
				}
				// the owner sees its own private rows beside every public one
				const owner_rows = await page(t, owner_h, { limit: 50 });
				assert.deepStrictEqual(
					owner_rows.ids,
					all_desc.filter((id) => visible.includes(id) || hidden.indexOf(id) % 2 === 0),
					'the owner reads public rows plus its own private ones'
				);
				assert.strictEqual(owner_rows.next_cursor, null, 'a short last page has no cursor');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_list: a row added between two fetches shifts no page; an edit moves a row to the front of updated_at',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_page_added' });
				const h = owner.create_session_headers();
				const t = fixture.fresh_transport();
				const kind = 'page_added_probe';
				const create = async (): Promise<string> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', { kind, data: {} }, h),
						CellCreateOutput
					).cell.id;
				const list = async (params: Record<string, unknown>) =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_list', { kind, ...params }, h),
						CellListOutput
					);
				const ids: Array<string> = [];
				for (let i = 0; i < 4; i++) ids.push(await create());
				const desc = [...ids].reverse();

				const first = await list({ limit: 2 });
				assert.deepStrictEqual(
					first.items.map((c) => c.id),
					desc.slice(0, 2)
				);
				assert.ok(first.next_cursor, 'a full first page has a cursor');
				// a newer row lands before the next fetch: newest first, it sorts
				// ahead of the cursor, so the next page is unmoved
				const added = await create();
				const second = await list({ limit: 2, cursor: first.next_cursor });
				assert.deepStrictEqual(
					second.items.map((c) => c.id),
					desc.slice(2),
					'the next page neither repeats nor skips a row'
				);
				assert.ok(
					!second.items.some((c) => c.id === added),
					'the added row is not on a page after the cursor'
				);

				// `updated_at` orders by the last edit, the creation until one: an
				// edit moves the oldest cell to the front
				const updated = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: ids[0], data: { label: 'edited' } },
					h
				);
				assert.ok(updated.ok, JSON.stringify(updated.error));
				const by_edit = await list({ order_by: 'updated_at', limit: 50 });
				assert.deepStrictEqual(
					by_edit.items.map((c) => c.id),
					[ids[0], added, ...desc.slice(0, 3)],
					'the edited cell first, then the never-edited ones by creation'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_list refuses a cursor of another order or another verb as cursor_invalid',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_page_cursor' });
				const h = owner.create_session_headers();
				const t = fixture.fresh_transport();
				const kind = 'page_cursor_probe';
				for (let i = 0; i < 3; i++) {
					assert.ok(
						(await cross_rpc_call(t, rpc_path, 'cell_create', { kind, data: {} }, h)).ok,
						'seed cell'
					);
				}
				const first = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_list', { kind, limit: 1 }, h),
					CellListOutput
				);
				const cursor = first.next_cursor;
				assert.ok(cursor?.startsWith('v1.cell_cd.'), `a created_at desc cursor: ${cursor}`);
				// the same cursor under the order that minted it pages on
				const next = await cross_rpc_call(t, rpc_path, 'cell_list', { kind, limit: 1, cursor }, h);
				assert.ok(next.ok, JSON.stringify(next.error));
				// under any other order it names no position
				for (const order of [
					{ order_direction: 'asc' },
					{ order_by: 'updated_at' },
					{ order_by: 'updated_at', order_direction: 'asc' }
				]) {
					const refused = await cross_rpc_call(
						t,
						rpc_path,
						'cell_list',
						{ kind, limit: 1, cursor, ...order },
						h
					);
					assert.strictEqual(refused.status, 400, JSON.stringify(order));
					assert.strictEqual(error_reason(refused), ERROR_CURSOR_INVALID, JSON.stringify(order));
				}
				// another list's cursor is no `cell_list` cursor (`invite_list`'s,
				// `admin_session_list`'s), nor is an untagged one, nor one whose tag
				// names an order with no list
				const [, micros, id] = cursor!.split('.').slice(1);
				for (const foreign of [
					`v1.invite_cd.${micros}.${id}`,
					`v1.session_cd.${micros}.${'ab'.repeat(32)}`,
					`v1.${micros}.${id}`,
					`v1.cd.${micros}.${id}`
				]) {
					const refused = await cross_rpc_call(
						t,
						rpc_path,
						'cell_list',
						{ kind, cursor: foreign },
						h
					);
					assert.strictEqual(refused.status, 400, foreign);
					assert.strictEqual(error_reason(refused), ERROR_CURSOR_INVALID, foreign);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_list ids: a batch at its cap answers whole with no cursor; a page field beside it is refused',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_ids_cap' });
				const h = owner.create_session_headers();
				const t = fixture.fresh_transport();
				// a batch past the default page: every id named comes back
				const named: Array<string> = [];
				for (let i = 0; i < CELL_LIST_LIMIT_DEFAULT + 2; i++) {
					named.push(
						expect_output(
							await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'ids_cap', data: {} }, h),
							CellCreateOutput
						).cell.id
					);
				}
				// the cap, filled out with ids naming no cell
				const ids = [...named];
				while (ids.length < CELL_LIST_LIMIT_MAX) ids.push(crypto.randomUUID());
				const batch = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_list', { ids }, h),
					CellListOutput
				);
				assert.deepStrictEqual(
					new Set(batch.items.map((c) => c.id)),
					new Set(named),
					'every live, viewable id named'
				);
				assert.strictEqual(batch.next_cursor, null, 'a batch is never paged');
				// one past the cap is the schema's refusal
				const over = await cross_rpc_call(
					t,
					rpc_path,
					'cell_list',
					{ ids: [...ids, crypto.randomUUID()] },
					h
				);
				assert_schema_refusal(over, 'ids past the cap');
				// a filter combines with a batch
				const filtered = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_list', { ids, kind: 'other_kind' }, h),
					CellListOutput
				);
				assert.deepStrictEqual(filtered.items, []);
				// a page field beside a batch is refused, a cursor minted by a page
				// included (a minted one, so a transcript reads its time as an offset)
				const { next_cursor } = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_list', { kind: 'ids_cap', limit: 1 }, h),
					CellListOutput
				);
				assert.ok(next_cursor, 'a page of one of many names the next');
				for (const extra of [
					{ limit: 5 },
					{ cursor: next_cursor },
					{ order_by: 'created_at' },
					{ order_direction: 'desc' }
				]) {
					const refused = await cross_rpc_call(
						t,
						rpc_path,
						'cell_list',
						{ ids: named.slice(0, 2), ...extra },
						h
					);
					assert.strictEqual(refused.status, 400, JSON.stringify(extra));
					assert.strictEqual(
						error_reason(refused),
						ERROR_CELL_LIST_IDS_UNPAGED,
						JSON.stringify(extra)
					);
				}
				// a null cursor is the first page, so it stands beside a batch
				const null_cursor = await cross_rpc_call(
					t,
					rpc_path,
					'cell_list',
					{ ids: named.slice(0, 2), cursor: null },
					h
				);
				assert.ok(null_cursor.ok, JSON.stringify(null_cursor.error));
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_list parent_id lists the children of one cell the caller may view',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_parent_owner' });
				const stranger = await fixture.create_account({ username: 'cell_parent_stranger' });
				const h = owner.create_session_headers();
				const t = fixture.fresh_transport();
				const make = async (params: Record<string, unknown>): Promise<string> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', { data: {}, ...params }, h),
						CellCreateOutput
					).cell.id;
				const parent = await make({ visibility: 'public' });
				const other_parent = await make({});
				const public_child = await make({ parent_id: parent, visibility: 'public' });
				const private_child = await make({ parent_id: parent });
				await make({ parent_id: other_parent });
				const children = async (headers: Record<string, string>): Promise<Set<string>> =>
					new Set(
						expect_output(
							await cross_rpc_call(t, rpc_path, 'cell_list', { parent_id: parent }, headers),
							CellListOutput
						).items.map((c) => c.id)
					);
				assert.deepStrictEqual(await children(h), new Set([public_child, private_child]));
				assert.deepStrictEqual(
					await children(stranger.create_session_headers()),
					new Set([public_child]),
					'a child the caller may not view is left out'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'a cell answers updated_by only to an editor and grant_count only to a manager',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_level_owner' });
				const stranger = await fixture.create_account({ username: 'cell_level_stranger' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const created = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'level_probe', data: {}, visibility: 'public' },
						owner_h
					),
					CellCreateOutput
				).cell;
				assert.strictEqual(created.grant_count, 0, 'the creator manages its cell');
				const updated = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id: created.id, data: { label: 'edited' } },
						owner_h
					),
					CellUpdateOutput
				).cell;
				assert.strictEqual(updated.updated_by, owner.actor.id);
				assert.strictEqual(updated.grant_count, 0);
				const as_seen = async (
					headers: Record<string, string>,
					transport = t
				): Promise<Array<{ updated_by: string | null; grant_count: number | null }>> => {
					const got = expect_output(
						await cross_rpc_call(transport, rpc_path, 'cell_get', { id: created.id }, headers),
						CellGetOutput
					).cell;
					const listed = expect_output(
						await cross_rpc_call(transport, rpc_path, 'cell_list', { ids: [created.id] }, headers),
						CellListOutput
					).items;
					assert.strictEqual(listed.length, 1);
					return [got, listed[0]!].map(({ updated_by, grant_count }) => ({
						updated_by,
						grant_count
					}));
				};
				const manager = { updated_by: owner.actor.id, grant_count: 0 };
				const viewer = { updated_by: null, grant_count: null };
				assert.deepStrictEqual(await as_seen(owner_h), [manager, manager], 'the owner');
				assert.deepStrictEqual(
					await as_seen(fixture.create_session_headers()),
					[manager, manager],
					'a global admin'
				);
				assert.deepStrictEqual(
					await as_seen(stranger.create_session_headers()),
					[viewer, viewer],
					'a viewer of a public cell'
				);
				assert.deepStrictEqual(
					await as_seen({}, fixture.fresh_transport({ origin: null })),
					[viewer, viewer],
					'anonymous'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud', 'cell_relations']),
			'an editor of a cell is answered updated_by, and grant_count only by its manager',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_level_grantor' });
				const editor = await fixture.create_account({ username: 'cell_level_editor' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const editor_h = editor.create_session_headers();
				const created = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'level_probe', data: {} },
						owner_h
					),
					CellCreateOutput
				).cell;
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_grant_create',
						{
							cell_id: created.id,
							level: 'editor',
							principal: { kind: 'actor', actor_id: editor.actor.id }
						},
						owner_h
					),
					CellGrantCreateOutput
				);
				const updated = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id: created.id, data: { label: 'by the editor' } },
						editor_h
					),
					CellUpdateOutput
				).cell;
				assert.strictEqual(updated.updated_by, editor.actor.id);
				assert.strictEqual(updated.grant_count, null, 'an editor is not told the grants');
				const as_seen = async (headers: Record<string, string>) => {
					const got = expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_get', { id: created.id }, headers),
						CellGetOutput
					).cell;
					const listed = expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_list', { ids: [created.id] }, headers),
						CellListOutput
					).items;
					assert.strictEqual(listed.length, 1);
					return [got, listed[0]!].map(({ updated_by, grant_count }) => ({
						updated_by,
						grant_count
					}));
				};
				const as_editor = { updated_by: editor.actor.id, grant_count: null };
				const as_manager = { updated_by: editor.actor.id, grant_count: 1 };
				assert.deepStrictEqual(await as_seen(editor_h), [as_editor, as_editor], 'the editor');
				assert.deepStrictEqual(await as_seen(owner_h), [as_manager, as_manager], 'the owner');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud'], setup_test_multi_actor !== undefined),
			'an account-grain caller is refused created_by and shared_with on cell_list',
			async () => {
				const fixture = await setup_test_multi_actor!();
				assert.ok(fixture.extra_actors.length >= 1, 'multi-actor setup seeded no second actor');
				const t = fixture.fresh_transport();
				const h = fixture.create_session_headers();
				// no `acting`: the account has two actors, so the caller acts as none
				for (const [params, reason] of [
					[{ created_by: fixture.actor.id }, ERROR_CELL_LIST_CREATED_BY_REQUIRES_AUTH],
					[{ shared_with: 'me' }, ERROR_CELL_LIST_SHARED_WITH_REQUIRES_AUTH]
				] as const) {
					const refused = await cross_rpc_call(t, rpc_path, 'cell_list', params, h);
					assert.strictEqual(refused.status, 400, JSON.stringify(params));
					assert.strictEqual(error_reason(refused), reason, JSON.stringify(params));
				}
				// naming an actor, the same filters are served
				for (const params of [{ created_by: fixture.actor.id }, { shared_with: 'me' }]) {
					const served = await cross_rpc_call(
						t,
						rpc_path,
						'cell_list',
						{ ...params, acting: fixture.actor.id },
						h
					);
					assert.ok(served.ok, `${JSON.stringify(params)}: ${JSON.stringify(served.error)}`);
				}
				// and an unfiltered list still serves the account-grain caller as anonymous
				const unfiltered = await cross_rpc_call(t, rpc_path, 'cell_list', {}, h);
				assert.ok(unfiltered.ok, JSON.stringify(unfiltered.error));
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_get without id or path → invalid_params',
			async () => {
				const fixture = await setup_test();
				const bad = await cross_rpc_call(
					fixture.fresh_transport(),
					rpc_path,
					'cell_get',
					{},
					fixture.create_session_headers()
				);
				assert.ok(!bad.ok, 'cell_get with empty params succeeded');
				// -32602 invalid_params (refine or handler guard).
				assert.strictEqual(bad.error?.code, -32602);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'null-auth cell_list with created_by → invalid_params',
			async () => {
				const fixture = await setup_test();
				const anon = fixture.fresh_transport({ origin: null });
				const bad = await cross_rpc_call(
					anon,
					rpc_path,
					'cell_list',
					{ created_by: fixture.actor.id },
					{}
				);
				assert.ok(!bad.ok, 'anon created_by filter accepted');
				assert.strictEqual(error_reason(bad), 'cell_list_created_by_requires_auth');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'authz before input-shape: a non-editor update with kind-in-data → 404, not the kind error',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_order_owner' });
				const other = await fixture.create_account({ username: 'cell_order_other' });
				const t = fixture.fresh_transport();
				const priv = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: {} },
						owner.create_session_headers()
					),
					CellCreateOutput
				).cell;
				// `can_edit` (404 IDOR mask) must fire before `reject_kind_in_data`
				// on both spines — a denied caller can't tell a malformed payload
				// from a missing cell.
				const edit = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: priv.id, data: { kind: 'post' } },
					other.create_session_headers()
				);
				assert.ok(!edit.ok, 'non-editor reached the kind check');
				assert.strictEqual(error_reason(edit), 'cell_not_found');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'authz before input-shape: a non-admin create with path + kind-in-data → 403, not the kind error',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_order_path' });
				const t = fixture.fresh_transport();
				// The path-admin gate (403) fires before `reject_kind_in_data`.
				const bad = await cross_rpc_call(
					t,
					rpc_path,
					'cell_create',
					{ data: { kind: 'note' }, path: 'parity/order' },
					owner.create_session_headers()
				);
				assert.ok(!bad.ok, 'non-admin path write was not refused first');
				assert.strictEqual(error_reason(bad), 'cell_path_admin_only');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'empty kind: rejected on create (cell_kind_empty); accepted as a filter that matches nothing',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_kind_empty' });
				const t = fixture.fresh_transport();
				const owner_headers = owner.create_session_headers();

				const empty = await cross_rpc_call(
					t,
					rpc_path,
					'cell_create',
					{ kind: '', data: {} },
					owner_headers
				);
				assert.ok(!empty.ok, 'an empty kind was stored');
				assert.strictEqual(error_reason(empty), 'cell_kind_empty');

				// The list filter accepts '' on both spines (TS dropped the
				// min-length Rust never had) and matches nothing — no cell carries
				// an empty kind.
				const note = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: {} },
						owner_headers
					),
					CellCreateOutput
				).cell;
				const listed = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_list', { kind: '' }, owner_headers),
					CellListOutput
				);
				assert.ok(
					!listed.items.some((c) => c.id === note.id),
					'empty-kind filter matched a non-empty-kind cell'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'kind length cap: stored whole at the cap; one unit past it is invalid_params on create and list',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_kind_cap' });
				const t = fixture.fresh_transport();
				const owner_headers = owner.create_session_headers();
				// an astral character costs two UTF-16 code units on both spines
				const astral_at_cap = '\u{1F600}'.repeat(CELL_KIND_LENGTH_MAX / 2);

				for (const kind of ['k'.repeat(CELL_KIND_LENGTH_MAX), astral_at_cap]) {
					assert.strictEqual(kind.length, CELL_KIND_LENGTH_MAX);
					const created = expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', { kind, data: {} }, owner_headers),
						CellCreateOutput
					).cell;
					assert.strictEqual(created.kind, kind, 'a kind at the cap must be stored whole');
					const listed = expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_list', { kind }, owner_headers),
						CellListOutput
					);
					assert.ok(
						listed.items.some((c) => c.id === created.id),
						'a kind filter at the cap must match the cell that carries it'
					);
				}

				for (const kind of ['k'.repeat(CELL_KIND_LENGTH_MAX + 1), astral_at_cap + 'k']) {
					for (const [method, params] of [
						['cell_create', { kind, data: {} }],
						['cell_list', { kind }]
					] as const) {
						const refused = await cross_rpc_call(t, rpc_path, method, params, owner_headers);
						assert.ok(!refused.ok, `${method} admitted a ${kind.length}-unit kind`);
						assert.strictEqual(refused.error?.code, -32602);
						assert.strictEqual(
							error_reason(refused),
							undefined,
							'a schema refusal carries no reason'
						);
					}
				}
			}
		);

		describe('mistyped data', () => {
			/** Count every cell, read as the keeper (an admin sees every row). */
			const count_cells = async (
				t: FetchTransport,
				keeper_headers: Record<string, string>
			): Promise<number> => {
				const { items: cells } = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_list',
						{ limit: CELL_LIST_LIMIT_MAX },
						keeper_headers
					),
					CellListOutput
				);
				assert.ok(
					cells.length < CELL_LIST_LIMIT_MAX,
					'the count needs a page that holds every cell'
				);
				return cells.length;
			};

			test_if(
				requires(capabilities, ['cell_crud']),
				'cell_create and cell_update refuse it as invalid_params before any cell check',
				async () => {
					const fixture = await setup_test();
					const writer = await fixture.create_account({ username: 'cell_data_writer' });
					const stranger = await fixture.create_account({ username: 'cell_data_stranger' });
					const t = fixture.fresh_transport();
					const keeper_headers = fixture.create_session_headers();
					const writer_headers = writer.create_session_headers();
					// the keeper's private cell, hidden from the stranger; the keeper
					// creates it so a backend that refuses a non-admin root runs the case
					const hidden = expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_create',
							{ kind: 'note', data: {} },
							keeper_headers
						),
						CellCreateOutput
					).cell.id;
					const missing = crypto.randomUUID();
					const before = await count_cells(t, keeper_headers);

					for (const data of MISTYPED_CELL_DATA) {
						const shown = JSON.stringify(data);
						assert_schema_refusal(
							await cross_rpc_call(t, rpc_path, 'cell_create', { data }, writer_headers),
							`cell_create data ${shown}`
						);
						for (const [cell_id, headers, who] of [
							[missing, writer_headers, 'a missing cell'],
							[hidden, stranger.create_session_headers(), 'a hidden cell']
						] as const) {
							assert_schema_refusal(
								await cross_rpc_call(t, rpc_path, 'cell_update', { cell_id, data }, headers),
								`cell_update of ${who} data ${shown}`
							);
						}
					}
					// the control: well-typed, the same call meets the 404 mask, so the
					// 400s above came before the cell check
					assert_cell_not_found(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_update',
							{ cell_id: hidden, data: {} },
							stranger.create_session_headers()
						),
						'cell_update of a hidden cell data {}'
					);
					assert.strictEqual(
						await count_cells(t, keeper_headers),
						before,
						'a refused write wrote a cell'
					);
				}
			);

			test_if(
				requires(capabilities, ['cell_crud', 'cell_relations']),
				'cell_clone refuses it in with_data_patch as invalid_params before any cell check',
				async () => {
					const fixture = await setup_test();
					const writer = await fixture.create_account({ username: 'cell_patch_writer' });
					const stranger = await fixture.create_account({ username: 'cell_patch_stranger' });
					const t = fixture.fresh_transport();
					const keeper_headers = fixture.create_session_headers();
					const hidden = expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_create',
							{ kind: 'note', data: {} },
							keeper_headers
						),
						CellCreateOutput
					).cell.id;
					const missing = crypto.randomUUID();
					const before = await count_cells(t, keeper_headers);

					for (const with_data_patch of MISTYPED_CELL_DATA) {
						for (const [source_id, headers, who] of [
							[missing, writer.create_session_headers(), 'a missing cell'],
							[hidden, stranger.create_session_headers(), 'a hidden cell']
						] as const) {
							assert_schema_refusal(
								await cross_rpc_call(
									t,
									rpc_path,
									'cell_clone',
									{ source_id, with_data_patch },
									headers
								),
								`cell_clone of ${who} with_data_patch ${JSON.stringify(with_data_patch)}`
							);
						}
					}
					// the control: well-typed, the same clone meets the 404 mask
					assert_cell_not_found(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_clone',
							{ source_id: hidden, with_data_patch: { label: 'patched' } },
							stranger.create_session_headers()
						),
						'cell_clone of a hidden cell with_data_patch {label}'
					);
					assert.strictEqual(
						await count_cells(t, keeper_headers),
						before,
						'a refused clone wrote a cell'
					);
				}
			);
		});
	});
};
