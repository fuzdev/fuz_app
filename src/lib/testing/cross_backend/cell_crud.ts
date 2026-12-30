import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the cell CRUD verbs: the lifecycle, the access
 * matrix, `cell_find`'s paging and filters, and the order of refusals.
 *
 * The verbs are stateful: an update, a delete, or a get by id needs the id of a
 * cell created first. The generic `describe_rpc_round_trip_tests` can't thread
 * one, so the cell verbs stay off the declared surface
 * (`create_spine_surface_spec`), and this suite and
 * `describe_cell_relations_cross_tests` (grant, field, item, clone, audit)
 * drive them instead.
 *
 * The order of refusals is part of the contract: a caller who can't edit a cell
 * gets the same answer to a malformed `cell_update` whether or not the cell exists.
 *
 * Gated on `capabilities.cell_crud`, and the cases using a grant or a clone on
 * `capabilities.cell_relations` as well. The 403 on a visibility write by a
 * non-owner editor needs a grant, so `describe_cell_relations_cross_tests` has it.
 *
 * @module
 */

import { describe, assert } from 'vitest';
import { is } from '@fuzdev/fuz_schema/schema.ts';

import { JSONRPC_ERROR_CODES, jsonrpc_error_messages } from '../../http/jsonrpc_errors.ts';
import { WireIssue } from '../../schema_issues.ts';

import {
	CELL_FIND_DATA_BYTES_MAX,
	CELL_FIND_LIMIT_DEFAULT,
	CELL_FIND_LIMIT_MAX,
	ERROR_CELL_FIND_CREATED_BY_REQUIRES_AUTH,
	ERROR_CELL_FIND_IDS_TOO_LARGE,
	ERROR_CELL_FIND_IDS_UNPAGED,
	ERROR_CELL_FIND_SHARED_WITH_REQUIRES_AUTH,
	ERROR_CELL_NONCE_SPENT,
	ERROR_CELL_REVISION_CONFLICT,
	CellCreateOutput,
	CellDeleteOutput,
	CellGetOutput,
	CellFindOutput,
	CellUpdateOutput,
	type CellNonce
} from '../../auth/cell_action_specs.ts';
import {
	CELL_KIND_LENGTH_MAX,
	CELL_PATH_LENGTH_MAX,
	CELL_REVISION_MAX
} from '../../auth/cell_json_schema.ts';
import { derive_cell_create_id } from '../../auth/cell_derived_id.ts';
import { CellGrantCreateOutput } from '../../auth/cell_grant_action_specs.ts';
import { create_rpc_request_text } from '../rpc_helpers.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call, error_reason, expect_output, type RpcResult } from './cross_rpc.ts';
import { assert_iso8601_seconds, assert_iso8601_seconds_nullable } from './wire_shapes.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions, SetupTest } from './setup.ts';
import { FIND_PAGE_MICROS_MAX } from '../../db/find_page.ts';
import { ERROR_CURSOR_INVALID } from '../../http/error_schemas.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';

/**
 * `data` values that are no `CellData` — not an object, or an object whose
 * `label` / `summary` is no string. Twin of `bad_data` in the Rust
 * `fuz_cell_actions/tests/cell_authz.rs`.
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

/**
 * `data` of `count` numbers, each a few bytes in a request and 303 in a page's
 * weight, since jsonb text writes `1e300` out in digits. At `HEAVY_COUNT`, two such
 * cells fit a page and three don't.
 */
const heavy_data = (count: number): { n: Array<number> } => ({
	n: Array.from({ length: count }, () => 1e300)
});

const HEAVY_COUNT = 3000;

/**
 * Keys Rust's `serde_json` reads as an instruction when a feature of it is on: an
 * object that opens with one parses as what the key's string says. A backend gives
 * them no meaning.
 */
const SPECIAL_JSON_KEYS: ReadonlyArray<string> = [
	'$serde_json::private::RawValue',
	'$serde_json::private::Number'
];

/** More numbers than one request may hold tokens (`MAX_JSON_TOKENS`). In a string they are one. */
const PAST_TOKEN_CAP_COUNT = 40_000;

const BACKSLASH = String.fromCharCode(92);

/** A nonce of the `cell_create` cases, fixed so that two backends' transcripts compare. */
const NONCE = '5d1f0c3b9a7e4826b0c4d2e6f8a13579' as CellNonce;

/** Another. */
const OTHER_NONCE = '5d1f0c3b9a7e4826b0c4d2e6f8a1357a' as CellNonce;

/** Values that are no `CellNonce`. */
const MALFORMED_NONCES: ReadonlyArray<unknown> = [
	null,
	'',
	NONCE.slice(1),
	`${NONCE}0`,
	NONCE.toUpperCase(),
	`${NONCE.slice(1)}g`,
	`${NONCE.slice(1)} `,
	`${NONCE}\n`,
	'5d1f0c3b-9a7e-4826-b0c4-d2e6f8a13579',
	0,
	[NONCE]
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

export interface CellCrudCrossTestOptions extends RpcPathCapabilityGatedCrossSuiteOptions {
	/**
	 * A fixture whose keeper account holds a second actor, for the
	 * account-grain `cell_find` refusals; the case is skipped without it.
	 */
	readonly setup_test_multi_actor?: SetupTest;
}

export const describe_cell_crud_cross_tests = (options: CellCrudCrossTestOptions): void => {
	const { setup_test, setup_test_multi_actor, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	describe('cell CRUD parity', () => {
		test_if(
			requires(capabilities, ['cell_crud']),
			'owner lifecycle: create → get → update → delete → find',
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

				// get by id — full CellGetOutput envelope; the cell has no relations
				const got = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_get', { id: cell_id }, owner_headers),
					CellGetOutput
				);
				assert.strictEqual(got.cell.id, cell_id);
				assert.deepStrictEqual(got.fields, []);
				assert.deepStrictEqual(got.items, []);
				assert.strictEqual(got.fields_truncated, false);
				assert.strictEqual(got.items_truncated, false);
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
					await cross_rpc_call(t, rpc_path, 'cell_find', {}, owner_headers),
					CellFindOutput
				);
				assert.ok(
					listed.rows.some((c) => c.id === cell_id),
					'owner cell_find omitted the cell'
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
			'a data or path write moves revision, updated_at and updated_by; a visibility change alone moves none',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_clock_owner' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				// the keeper, a global admin, who alone may write a `path`
				const admin_h = fixture.create_session_headers();
				// A fresh cell each time: wire stamps have second precision, so only
				// a first write's stamp shows, by no longer being null.
				const cases: ReadonlyArray<{
					what: string;
					headers: Record<string, string>;
					patches: ReadonlyArray<Record<string, unknown>>;
					revision: number;
					updated_by: string | null;
				}> = [
					{
						what: 'data',
						headers: owner_h,
						patches: [{ data: { label: 'a' } }],
						revision: 1,
						updated_by: owner.actor.id
					},
					{
						what: 'the same data twice',
						headers: owner_h,
						patches: [{ data: { label: 'a' } }, { data: { label: 'a' } }],
						revision: 2,
						updated_by: owner.actor.id
					},
					{
						what: 'a path',
						headers: admin_h,
						patches: [{ path: '/cell_clock' }],
						revision: 1,
						updated_by: fixture.actor.id
					},
					{
						what: 'a path set and cleared',
						headers: admin_h,
						patches: [{ path: '/cell_clock_cleared' }, { path: null }],
						revision: 2,
						updated_by: fixture.actor.id
					},
					{
						what: 'data, then a visibility change by another',
						headers: admin_h,
						patches: [{ data: { label: 'a' } }, { visibility: 'public' }],
						revision: 1,
						updated_by: fixture.actor.id
					},
					{
						what: 'a visibility change',
						headers: owner_h,
						patches: [{ visibility: 'public' }],
						revision: 0,
						updated_by: null
					},
					{
						what: 'the same visibility',
						headers: owner_h,
						patches: [{ visibility: 'private' }],
						revision: 0,
						updated_by: null
					},
					{ what: 'an empty patch', headers: owner_h, patches: [{}], revision: 0, updated_by: null }
				];
				for (const { what, headers, patches, revision, updated_by } of cases) {
					const { cell } = expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, owner_h),
						CellCreateOutput
					);
					assert.strictEqual(cell.revision, 0, what);
					assert.strictEqual(cell.updated_at, null, what);
					let written = cell;
					for (const patch of patches) {
						written = expect_output(
							await cross_rpc_call(
								t,
								rpc_path,
								'cell_update',
								{ cell_id: cell.id, ...patch },
								headers
							),
							CellUpdateOutput
						).cell;
					}
					const read = expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_get', { id: cell.id }, owner_h),
						CellGetOutput
					).cell;
					for (const answered of [written, read]) {
						assert.strictEqual(answered.revision, revision, what);
						assert.strictEqual(answered.updated_by, updated_by, what);
						assert.strictEqual(answered.updated_at !== null, revision > 0, what);
					}
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_update at another expected_revision is a 409 with current_revision, whatever the patch, and writes nothing',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_exprev_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const { id } = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: { label: 'v0' } },
						h
					),
					CellCreateOutput
				).cell;
				// the keeper is admin, who alone writes a `path`
				const admin_h = fixture.create_session_headers();
				const update = (params: Record<string, unknown>) =>
					cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id: id, ...params },
						'path' in params ? admin_h : h
					);

				const first = expect_output(
					await update({ data: { label: 'v1' }, expected_revision: 0 }),
					CellUpdateOutput
				).cell;
				assert.strictEqual(first.revision, 1);

				// the revision before the cell's, the one after it, and the largest one
				for (const expected_revision of [0, 2, CELL_REVISION_MAX]) {
					for (const patch of [
						{ data: { label: 'v2' } },
						{ path: 'parity/exprev_moved' },
						{ path: null },
						{ visibility: 'public' },
						// the visibility it has, and nothing: neither would move the revision
						{ visibility: 'private' },
						{}
					]) {
						const label = `expected ${expected_revision}, ${JSON.stringify(patch)}`;
						const refused = await update({ ...patch, expected_revision });
						assert.strictEqual(refused.status, 409, label);
						assert.deepStrictEqual(
							refused.error,
							{
								code: JSONRPC_ERROR_CODES.conflict,
								message: 'cell has changed since expected_revision',
								data: { reason: ERROR_CELL_REVISION_CONFLICT, current_revision: 1 }
							},
							label
						);
					}
				}
				const read = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_get', { id }, h),
					CellGetOutput
				).cell;
				assert.deepStrictEqual(read, first, 'a refused update wrote the cell');

				// at the cell's revision, each lands
				let expected_revision = 1;
				for (const [patch, revision] of [
					[{ visibility: 'public' }, 1],
					[{}, 1],
					[{ data: { label: 'v2' } }, 2],
					[{ path: 'parity/exprev_moved' }, 3]
				] as const) {
					const { cell } = expect_output(
						await update({ ...patch, expected_revision }),
						CellUpdateOutput
					);
					expected_revision = cell.revision;
					assert.strictEqual(cell.revision, revision, JSON.stringify(patch));
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			"cell_update's expected_revision is checked after the path gate and the 404 mask, before `data`",
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_exprev_order_owner' });
				const other = await fixture.create_account({ username: 'cell_exprev_order_other' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const other_h = other.create_session_headers();
				const create = async (visibility: string): Promise<string> =>
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_create',
							{ kind: 'note', data: {}, visibility },
							owner_h
						),
						CellCreateOutput
					).cell.id;
				const hidden = await create('private');
				const viewable = await create('public');
				const update = (params: Record<string, unknown>, headers: Record<string, string>) =>
					cross_rpc_call(t, rpc_path, 'cell_update', params, headers);

				// a caller who can't edit the cell learns nothing of its revision
				for (const [cell_id, who] of [
					[crypto.randomUUID(), 'a missing cell'],
					[hidden, 'a hidden cell'],
					[viewable, 'a cell only viewed']
				] as const) {
					for (const expected_revision of [0, 1]) {
						assert_cell_not_found(
							await update({ cell_id, data: {}, expected_revision }, other_h),
							`${who}, expected ${expected_revision}`
						);
					}
				}
				const by_path = await update(
					{ cell_id: hidden, path: 'parity/exprev', expected_revision: 1 },
					owner_h
				);
				assert.strictEqual(by_path.status, 403);
				assert.strictEqual(error_reason(by_path), 'cell_path_admin_only');
				const by_data = await update(
					{ cell_id: hidden, data: { kind: 'post' }, expected_revision: 1 },
					owner_h
				);
				assert.strictEqual(by_data.status, 409);
				assert.strictEqual(error_reason(by_data), ERROR_CELL_REVISION_CONFLICT);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'an expected_revision that is no revision is invalid_params, before the path gate and any cell check',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_exprev_bad_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const { id } = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, h),
					CellCreateOutput
				).cell;
				for (const expected_revision of [null, -1, CELL_REVISION_MAX + 1, 0.5, '0', true]) {
					for (const [params, what] of [
						[{ cell_id: id, data: {} }, 'the cell'],
						[{ cell_id: crypto.randomUUID(), data: {} }, 'a missing cell'],
						[{ cell_id: id, path: 'parity/exprev' }, "a non-admin's path"]
					] as const) {
						assert_schema_refusal(
							await cross_rpc_call(t, rpc_path, 'cell_update', { ...params, expected_revision }, h),
							`${what}, expected ${JSON.stringify(expected_revision)}`
						);
					}
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'a cell_create resent with its nonce answers the cell the first one made, as it is now, whatever it asks for',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_nonce_owner' });
				const other = await fixture.create_account({ username: 'cell_nonce_other' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const kind = 'nonce_probe';
				const create = async (
					params: Record<string, unknown>,
					headers: Record<string, string> = h
				) =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', params, headers),
						CellCreateOutput
					);

				// no nonce: two cells
				const plain = await create({ kind: 'nonce_plain', data: {} });
				assert.strictEqual(plain.created, true);
				const plain_again = await create({ kind: 'nonce_plain', data: {} });
				assert.strictEqual(plain_again.created, true);
				assert.notStrictEqual(plain_again.cell.id, plain.cell.id);

				const first = await create({ kind, data: { label: 'v0' }, nonce: NONCE });
				assert.strictEqual(first.created, true);
				assert.strictEqual(
					first.cell.id,
					derive_cell_create_id(owner.actor.id, NONCE),
					'the id a client derives'
				);
				assert.deepStrictEqual(await create({ kind, data: { label: 'v0' }, nonce: NONCE }), {
					cell: first.cell,
					created: false
				});

				const { cell: edited } = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id: first.cell.id, data: { label: 'v1' } },
						h
					),
					CellUpdateOutput
				);
				// each past the grammar, and refused of a create that isn't a repeat
				for (const params of [
					{ kind, data: { label: 'v2' }, visibility: 'public' },
					{ kind: 'nonce_other', data: {} },
					{ kind: '', data: {} },
					{ kind, data: { kind } },
					{ kind, data: {}, path: 'parity/nonce' },
					{ kind, data: {}, parent_id: plain.cell.id },
					{ kind, data: {}, parent_id: crypto.randomUUID() }
				]) {
					assert.deepStrictEqual(
						await create({ ...params, nonce: NONCE }),
						{ cell: edited, created: false },
						JSON.stringify(params)
					);
				}

				// another nonce, and another actor's use of this one, make cells of their own
				const second = await create({ kind, data: {}, nonce: OTHER_NONCE });
				assert.strictEqual(second.created, true);
				assert.notStrictEqual(second.cell.id, first.cell.id);
				const others = await create(
					{ kind, data: {}, nonce: NONCE },
					other.create_session_headers()
				);
				assert.strictEqual(others.created, true);
				assert.strictEqual(others.cell.id, derive_cell_create_id(other.actor.id, NONCE));

				const { rows } = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_find', { kind }, h),
					CellFindOutput
				);
				assert.deepStrictEqual(
					rows.map((c) => c.id).sort(),
					[first.cell.id, second.cell.id].sort(),
					'a repeat makes no cell'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'a cell_create resent after its cell was deleted is a 409 cell_nonce_spent, never the 404 of a create that made nothing',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_nonce_spent' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const create = (params: Record<string, unknown>) =>
					cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {}, ...params }, h);
				const { cell: parent } = expect_output(await create({}), CellCreateOutput);
				const child = { parent_id: parent.id, nonce: NONCE };
				const { cell } = expect_output(await create(child), CellCreateOutput);

				// the parent gone, the repeat still answers its cell, and a new create doesn't
				expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_delete', { cell_id: parent.id }, h),
					CellDeleteOutput
				);
				assert.deepStrictEqual(expect_output(await create(child), CellCreateOutput), {
					cell,
					created: false
				});
				assert_cell_not_found(
					await create({ ...child, nonce: OTHER_NONCE }),
					'a create under a deleted parent'
				);

				expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_delete', { cell_id: cell.id }, h),
					CellDeleteOutput
				);
				for (const params of [child, { nonce: NONCE }]) {
					const spent = await create(params);
					assert.strictEqual(spent.status, 409, JSON.stringify(spent));
					assert.deepStrictEqual(spent.error, {
						code: JSONRPC_ERROR_CODES.conflict,
						message: 'cell nonce is already used',
						data: { reason: ERROR_CELL_NONCE_SPENT }
					});
				}

				// the refused create spent no nonce
				const after = expect_output(await create({ nonce: OTHER_NONCE }), CellCreateOutput);
				assert.strictEqual(after.created, true);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'a nonce that is no CellNonce is invalid_params, before the path gate; the rest of the grammar holds on a repeat',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_nonce_bad' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const create = (params: Record<string, unknown>) =>
					cross_rpc_call(t, rpc_path, 'cell_create', { data: {}, ...params }, h);
				for (const nonce of MALFORMED_NONCES) {
					assert_schema_refusal(await create({ nonce }), `nonce ${JSON.stringify(nonce)}`);
					assert_schema_refusal(
						await create({ nonce, path: 'parity/nonce_bad' }),
						`a non-admin's path, nonce ${JSON.stringify(nonce)}`
					);
				}
				for (const nonce of ['0'.repeat(32), 'f'.repeat(32), NONCE]) {
					assert.strictEqual(
						expect_output(await create({ nonce }), CellCreateOutput).created,
						true,
						nonce
					);
				}
				for (const params of [
					{ kind: 'a'.repeat(CELL_KIND_LENGTH_MAX + 1) },
					{ path: '' },
					{ path: 'a'.repeat(CELL_PATH_LENGTH_MAX + 1) },
					{ data: 'not_an_object' },
					{ no_such_key: 1 }
				]) {
					assert_schema_refusal(
						await create({ ...params, nonce: NONCE }),
						`a repeat with ${JSON.stringify(params).slice(0, 40)}`
					);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_crud'], setup_test_multi_actor !== undefined),
			"a nonce makes a cell for each of an account's actors",
			async () => {
				const fixture = await setup_test_multi_actor!();
				const t = fixture.fresh_transport();
				const h = fixture.create_session_headers();
				const sibling = fixture.extra_actors[0];
				assert.ok(sibling, 'multi-actor setup seeded no second actor');
				for (const created of [true, false]) {
					for (const actor of [fixture.actor, sibling]) {
						const r = expect_output(
							await cross_rpc_call(
								t,
								rpc_path,
								'cell_create',
								{ data: {}, nonce: NONCE, acting: actor.id },
								h
							),
							CellCreateOutput
						);
						assert.strictEqual(r.created, created);
						assert.strictEqual(r.cell.id, derive_cell_create_id(actor.id, NONCE));
						assert.strictEqual(r.cell.created_by, actor.id);
					}
				}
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

				const anon_find = expect_output(
					await cross_rpc_call(anon, rpc_path, 'cell_find', {}, {}),
					CellFindOutput
				);
				const anon_ids = anon_find.rows.map((c) => c.id);
				assert.ok(anon_ids.includes(pub.id), 'anon list missing public cell');
				assert.ok(!anon_ids.includes(priv.id), 'anon list leaked private cell');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_find {ids: []} matches no cell, not every visible one',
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
					await cross_rpc_call(t, rpc_path, 'cell_find', {}, headers),
					CellFindOutput
				);
				assert.ok(
					all.rows.some((c) => c.id === cell.id),
					'the owner must see the cell unfiltered'
				);

				// an empty id list names no cell: an empty page, never the unfiltered one
				const none = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_find', { ids: [] }, headers),
					CellFindOutput
				);
				assert.deepStrictEqual(none.rows, [], '`ids: []` must match nothing');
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

				// `null` clears a path, so it is a write as well
				const clear_path = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: owned.id, path: null },
					owner_headers
				);
				assert.ok(!clear_path.ok, 'non-admin cleared a path');
				assert.strictEqual(error_reason(clear_path), 'cell_path_admin_only');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'a null path clears it, and leaves it free to take again',
			async () => {
				const fixture = await setup_test();
				const t = fixture.fresh_transport();
				// `path` writes are admin-only; the keeper is admin.
				const headers = fixture.create_session_headers();
				const params = { kind: 'note', data: {}, path: 'parity/cleared' };
				const { cell } = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', params, headers),
					CellCreateOutput
				);
				const cleared = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id: cell.id, path: null },
						headers
					),
					CellUpdateOutput
				);
				assert.strictEqual(cleared.cell.path, null);
				const next = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', params, headers),
					CellCreateOutput
				);
				assert.strictEqual(next.cell.path, 'parity/cleared');
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'malformed path by non-admin → invalid_params, ahead of the 403 (create and update)',
			async () => {
				const fixture = await setup_test();
				const caller = await fixture.create_account({ username: 'cell_path_malformed' });
				const t = fixture.fresh_transport();
				const headers = caller.create_session_headers();
				const cell_id = crypto.randomUUID();
				const refuse = async (
					path: string,
					check: (r: RpcResult, label: string) => void
				): Promise<void> => {
					for (const [method, params] of [
						['cell_create', { data: {}, path }],
						['cell_update', { cell_id, path }]
					] as const) {
						const r = await cross_rpc_call(t, rpc_path, method, params, headers);
						check(r, `${method} with a path of ${path.length} units`);
					}
				};

				await refuse('', assert_schema_refusal);
				await refuse('p'.repeat(CELL_PATH_LENGTH_MAX + 1), assert_schema_refusal);
				// the control: at the cap, the same calls meet the admin-only refusal, so the
				// 400s above came before it
				await refuse('p'.repeat(CELL_PATH_LENGTH_MAX), (r, label) => {
					assert.strictEqual(r.status, 403, label);
					assert.strictEqual(error_reason(r), 'cell_path_admin_only', label);
				});
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_find pages by cursor; hidden rows never crowd visible ones out of a page',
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
						await cross_rpc_call(transport, rpc_path, 'cell_find', { kind, ...params }, headers),
						CellFindOutput
					);
					return { ids: out.rows.map((c) => c.id), next_cursor: out.next_cursor };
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

		/** A caller with a transport, to create cells and page through them by kind. */
		const setup_page_caller = async (username: string) => {
			const fixture = await setup_test();
			const caller = await fixture.create_account({ username });
			const t = fixture.fresh_transport();
			const headers = caller.create_session_headers();
			const create = async (
				kind: string,
				data: Record<string, unknown>,
				h: Record<string, string> = headers
			): Promise<string> =>
				expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind, data }, h),
					CellCreateOutput
				).cell.id;
			const find = (params: Record<string, unknown>): Promise<RpcResult> =>
				cross_rpc_call(t, rpc_path, 'cell_find', params, headers);
			/** The ids of every page, oldest first, following `next_cursor` to the end. */
			const page_ids = async (params: Record<string, unknown>): Promise<Array<Array<string>>> => {
				const pages: Array<Array<string>> = [];
				let cursor: string | null = null;
				do {
					const out: CellFindOutput = expect_output(
						await find({ order_direction: 'asc', ...params, cursor }),
						CellFindOutput
					);
					pages.push(out.rows.map((c) => c.id));
					cursor = out.next_cursor;
					assert.ok(pages.length <= 20, 'paging never ends');
				} while (cursor !== null);
				return pages;
			};
			return { fixture, t, headers, create, find, page_ids };
		};

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_find ends a page at its byte bound, and the cursor goes on',
			async () => {
				const { t, headers, create, page_ids } = await setup_page_caller('cell_bytes_owner');
				const ids: Array<string> = [];
				for (let i = 0; i < 5; i++) ids.push(await create('heavy', heavy_data(HEAVY_COUNT)));
				const tiled = [ids.slice(0, 2), ids.slice(2, 4), ids.slice(4)];
				assert.deepStrictEqual(await page_ids({ kind: 'heavy' }), tiled);
				assert.deepStrictEqual(
					await page_ids({ kind: 'heavy', order_direction: 'desc' }),
					[[ids[4], ids[3]], [ids[2], ids[1]], [ids[0]]],
					'newest first'
				);
				assert.deepStrictEqual(
					await page_ids({ kind: 'heavy', limit: 1 }),
					ids.map((id) => [id]),
					'a limit under the bound'
				);
				assert.deepStrictEqual(
					await page_ids({ kind: 'heavy', limit: 2 }),
					tiled,
					'a limit where the bound falls'
				);

				// The bound itself, in bytes: `é` is two, and `{"s": ""}` is nine.
				const wrapper_bytes = 9;
				const half = { s: 'é'.repeat(450_000) };
				const rest = CELL_FIND_DATA_BYTES_MAX - 2 * (900_000 + wrapper_bytes) - wrapper_bytes;
				const edge = [
					await create('edge', half),
					await create('edge', half),
					await create('edge', { s: 'x'.repeat(rest) })
				];
				assert.deepStrictEqual(await page_ids({ kind: 'edge' }), [edge], 'at the bound');
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id: edge[2], data: { s: 'x'.repeat(rest + 1) } },
						headers
					),
					CellUpdateOutput
				);
				assert.deepStrictEqual(
					await page_ids({ kind: 'edge' }),
					[edge.slice(0, 2), edge.slice(2)],
					'a byte past the bound'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_find answers a cell past the bound alone',
			async () => {
				const { create, page_ids, find } = await setup_page_caller('cell_bytes_alone');
				const before = await create('alone', {});
				const huge = await create('alone', heavy_data(16_000));
				const after = await create('alone', {});
				assert.deepStrictEqual(await page_ids({ kind: 'alone' }), [[before], [huge], [after]]);
				const batch = expect_output(await find({ ids: [huge] }), CellFindOutput);
				assert.deepStrictEqual(
					batch.rows.map((c) => c.id),
					[huge],
					'an `ids` batch of one cell is never too large'
				);
				assert.strictEqual(batch.next_cursor, null);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_find answers the data a cell was given',
			async () => {
				const { create, find } = await setup_page_caller('cell_find_data');
				const data = {
					b: [1, -5, 0.1, 1e300, true, false, null],
					aa: { '': {}, 'é"\\\n': '\u0001\u2028😀"\\/' },
					empty: [[], {}, '']
				};
				const id = await create('data', data);
				for (const params of [{ kind: 'data' }, { ids: [id] }]) {
					const { rows } = expect_output(await find(params), CellFindOutput);
					assert.deepStrictEqual(
						rows.map((r) => r.data),
						[data],
						JSON.stringify(params)
					);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			"a hidden cell doesn't shorten a page",
			async () => {
				const { fixture, create, page_ids } = await setup_page_caller('cell_bytes_viewer');
				const other = await fixture.create_account({ username: 'cell_bytes_hider' });
				const other_h = other.create_session_headers();
				const mine: Array<string> = [];
				for (let i = 0; i < 4; i++) {
					mine.push(await create('mixed', i === 1 ? heavy_data(HEAVY_COUNT) : {}));
					await create('mixed', heavy_data(HEAVY_COUNT), other_h);
				}
				assert.deepStrictEqual(await page_ids({ kind: 'mixed' }), [mine]);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'data keyed as a JSON library’s private marker comes back as it was sent, its string unread',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_special_key_owner' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const text_past_the_cap = `[${Array(PAST_TOKEN_CAP_COUNT).fill('0').join(',')}]`;
				const send = async (method: string, params_json: string): Promise<RpcResult> => {
					const res = await t(rpc_path, {
						method: 'POST',
						headers: { 'content-type': 'application/json', ...owner_h },
						body: create_rpc_request_text(method, params_json)
					});
					const { result, error } = (await res.json()) as Pick<RpcResult, 'result' | 'error'>;
					return { status: res.status, ok: res.ok, result, error };
				};
				for (const key of SPECIAL_JSON_KEYS) {
					// the escape is the same key once parsed, and hides it from a scan of the text
					for (const key_json of [
						JSON.stringify(key),
						JSON.stringify(key).replace('$', `${BACKSLASH}u0024`)
					]) {
						for (const value of ['0', '{"a":[1]}', 'not json', text_past_the_cap]) {
							const label = `${key_json}: ${value.slice(0, 20)}`;
							const marked = { [key]: value };
							const marked_json = `{${key_json}:${JSON.stringify(value)}}`;
							// as the whole of `data`, and inside it
							for (const [data, data_json] of [
								[marked, marked_json],
								[{ a: [marked] }, `{"a":[${marked_json}]}`]
							] as const) {
								const { cell } = expect_output(
									await send('cell_create', `{"kind":"note","data":${data_json}}`),
									CellCreateOutput
								);
								assert.deepStrictEqual(cell.data, data, `${label}: created`);
								const updated = expect_output(
									await send('cell_update', `{"cell_id":"${cell.id}","data":${data_json}}`),
									CellUpdateOutput
								);
								assert.deepStrictEqual(updated.cell.data, data, `${label}: updated`);
								const read = expect_output(
									await cross_rpc_call(t, rpc_path, 'cell_get', { id: cell.id }, owner_h),
									CellGetOutput
								);
								assert.deepStrictEqual(read.cell.data, data, `${label}: read`);
								const { rows } = expect_output(
									await cross_rpc_call(t, rpc_path, 'cell_find', { ids: [cell.id] }, owner_h),
									CellFindOutput
								);
								assert.deepStrictEqual(rows[0]?.data, data, `${label}: found`);
							}
						}
					}
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_find ids past the bound is refused',
			async () => {
				const { fixture, create, find } = await setup_page_caller('cell_bytes_ids');
				const other = await fixture.create_account({ username: 'cell_bytes_ids_hider' });
				const [a, b, c] = [
					await create('batch', heavy_data(HEAVY_COUNT)),
					await create('batch', heavy_data(HEAVY_COUNT)),
					await create('batch', heavy_data(HEAVY_COUNT))
				];
				const hidden = await create(
					'batch',
					heavy_data(HEAVY_COUNT),
					other.create_session_headers()
				);
				const refused = await find({ ids: [a, b, c] });
				assert.strictEqual(refused.status, 400, JSON.stringify(refused.error));
				assert.strictEqual(refused.error?.code, JSONRPC_ERROR_CODES.invalid_params);
				assert.strictEqual(error_reason(refused), ERROR_CELL_FIND_IDS_TOO_LARGE);

				for (const [label, ids] of [
					['two cells', [a, b]],
					['one of them named twice', [a, b, a]],
					['a hidden one beside them', [a, hidden, b]]
				] as const) {
					const out = expect_output(await find({ ids }), CellFindOutput);
					assert.deepStrictEqual(
						out.rows.map((r) => r.id),
						[b, a],
						label
					);
					assert.strictEqual(out.next_cursor, null, label);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_find: a row added between two fetches shifts no page; an edit moves a row to the front of updated_at',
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
						await cross_rpc_call(t, rpc_path, 'cell_find', { kind, ...params }, h),
						CellFindOutput
					);
				const ids: Array<string> = [];
				for (let i = 0; i < 4; i++) ids.push(await create());
				const desc = [...ids].reverse();

				const first = await list({ limit: 2 });
				assert.deepStrictEqual(
					first.rows.map((c) => c.id),
					desc.slice(0, 2)
				);
				assert.ok(first.next_cursor, 'a full first page has a cursor');
				// a newer row lands before the next fetch: newest first, it sorts
				// ahead of the cursor, so the next page is unmoved
				const added = await create();
				const second = await list({ limit: 2, cursor: first.next_cursor });
				assert.deepStrictEqual(
					second.rows.map((c) => c.id),
					desc.slice(2),
					'the next page neither repeats nor skips a row'
				);
				assert.ok(
					!second.rows.some((c) => c.id === added),
					'the added row is not on a page after the cursor'
				);

				// `updated_at` orders by the last content write, the creation until
				// one: an edit moves the oldest cell to the front, and a visibility
				// change moves none
				const published = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: ids[1], visibility: 'public' },
					h
				);
				assert.ok(published.ok, JSON.stringify(published.error));
				const updated = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: ids[0], data: { label: 'edited' } },
					h
				);
				assert.ok(updated.ok, JSON.stringify(updated.error));
				const republished = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: ids[1], visibility: 'private' },
					h
				);
				assert.ok(republished.ok, JSON.stringify(republished.error));
				const by_edit = await list({ order_by: 'updated_at', limit: 50 });
				assert.deepStrictEqual(
					by_edit.rows.map((c) => c.id),
					[ids[0], added, ...desc.slice(0, 3)],
					'the edited cell first, then the never-edited ones by creation'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_find reads a page after the largest cursor: every row newest first, none oldest first',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_page_largest' });
				const h = owner.create_session_headers();
				const t = fixture.fresh_transport();
				const kind = 'page_largest_probe';
				// a row to compare with the cursor, whose instant a find of none never computes
				const id = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind, data: {} }, h),
					CellCreateOutput
				).cell.id;
				for (const order_by of ['created_at', 'updated_at']) {
					for (const [order_direction, expected] of [
						['desc', [id]],
						['asc', []]
					] as const) {
						const tag = `cell_${order_by[0]}${order_direction[0]}`;
						const cursor = `v1.${tag}.${FIND_PAGE_MICROS_MAX}.${id}`;
						const out = expect_output(
							await cross_rpc_call(
								t,
								rpc_path,
								'cell_find',
								{ kind, order_by, order_direction, cursor },
								h
							),
							CellFindOutput
						);
						assert.deepStrictEqual(
							out.rows.map((c) => c.id),
							[...expected],
							tag
						);
						assert.strictEqual(out.next_cursor, null, tag);
					}
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_find refuses a cursor of another order or another verb as cursor_invalid',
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
					await cross_rpc_call(t, rpc_path, 'cell_find', { kind, limit: 1 }, h),
					CellFindOutput
				);
				const cursor = first.next_cursor;
				assert.ok(cursor?.startsWith('v1.cell_cd.'), `a created_at desc cursor: ${cursor}`);
				// the same cursor under the order that minted it pages on
				const next = await cross_rpc_call(t, rpc_path, 'cell_find', { kind, limit: 1, cursor }, h);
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
						'cell_find',
						{ kind, limit: 1, cursor, ...order },
						h
					);
					assert.strictEqual(refused.status, 400, JSON.stringify(order));
					assert.strictEqual(error_reason(refused), ERROR_CURSOR_INVALID, JSON.stringify(order));
				}
				// another find's cursor is no `cell_find` cursor (`invite_find`'s,
				// `admin_session_find`'s), nor is an untagged one, nor one whose tag
				// names an order with no find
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
						'cell_find',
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
			'cell_find ids: a batch at its cap answers whole with no cursor; a page field beside it is refused',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_ids_cap' });
				const h = owner.create_session_headers();
				const t = fixture.fresh_transport();
				// a batch past the default page: every id named comes back
				const named: Array<string> = [];
				for (let i = 0; i < CELL_FIND_LIMIT_DEFAULT + 2; i++) {
					named.push(
						expect_output(
							await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'ids_cap', data: {} }, h),
							CellCreateOutput
						).cell.id
					);
				}
				// the cap, filled out with ids naming no cell
				const ids = [...named];
				while (ids.length < CELL_FIND_LIMIT_MAX) ids.push(crypto.randomUUID());
				const batch = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_find', { ids }, h),
					CellFindOutput
				);
				assert.deepStrictEqual(
					new Set(batch.rows.map((c) => c.id)),
					new Set(named),
					'every live, viewable id named'
				);
				assert.strictEqual(batch.next_cursor, null, 'a batch is never paged');
				// one past the cap is the schema's refusal
				const over = await cross_rpc_call(
					t,
					rpc_path,
					'cell_find',
					{ ids: [...ids, crypto.randomUUID()] },
					h
				);
				assert_schema_refusal(over, 'ids past the cap');
				// a filter combines with a batch
				const filtered = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_find', { ids, kind: 'other_kind' }, h),
					CellFindOutput
				);
				assert.deepStrictEqual(filtered.rows, []);
				// a page field beside a batch is refused, a cursor minted by a page
				// included (a minted one, so a transcript reads its time as an offset)
				const { next_cursor } = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_find', { kind: 'ids_cap', limit: 1 }, h),
					CellFindOutput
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
						'cell_find',
						{ ids: named.slice(0, 2), ...extra },
						h
					);
					assert.strictEqual(refused.status, 400, JSON.stringify(extra));
					assert.strictEqual(
						error_reason(refused),
						ERROR_CELL_FIND_IDS_UNPAGED,
						JSON.stringify(extra)
					);
				}
				// a null cursor is the first page, so it stands beside a batch
				const null_cursor = await cross_rpc_call(
					t,
					rpc_path,
					'cell_find',
					{ ids: named.slice(0, 2), cursor: null },
					h
				);
				assert.ok(null_cursor.ok, JSON.stringify(null_cursor.error));
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'cell_find parent_id lists the children of one cell the caller may view',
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
							await cross_rpc_call(t, rpc_path, 'cell_find', { parent_id: parent }, headers),
							CellFindOutput
						).rows.map((c) => c.id)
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
					manages: boolean,
					transport = t
				): Promise<Array<{ updated_by: string | null; grant_count: number | null }>> => {
					const read = expect_output(
						await cross_rpc_call(transport, rpc_path, 'cell_get', { id: created.id }, headers),
						CellGetOutput
					);
					assert.strictEqual(read.can_edit, manages);
					assert.strictEqual(read.can_grant, manages);
					const got = read.cell;
					const listed = expect_output(
						await cross_rpc_call(transport, rpc_path, 'cell_find', { ids: [created.id] }, headers),
						CellFindOutput
					).rows;
					assert.strictEqual(listed.length, 1);
					return [got, listed[0]!].map(({ updated_by, grant_count }) => ({
						updated_by,
						grant_count
					}));
				};
				const manager = { updated_by: owner.actor.id, grant_count: 0 };
				const viewer = { updated_by: null, grant_count: null };
				assert.deepStrictEqual(await as_seen(owner_h, true), [manager, manager], 'the owner');
				assert.deepStrictEqual(
					await as_seen(fixture.create_session_headers(), true),
					[manager, manager],
					'a global admin'
				);
				assert.deepStrictEqual(
					await as_seen(stranger.create_session_headers(), false),
					[viewer, viewer],
					'a viewer of a public cell'
				);
				assert.deepStrictEqual(
					await as_seen({}, false, fixture.fresh_transport({ origin: null })),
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
						await cross_rpc_call(t, rpc_path, 'cell_find', { ids: [created.id] }, headers),
						CellFindOutput
					).rows;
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
			'an account-grain caller is refused created_by and shared_with on cell_find',
			async () => {
				const fixture = await setup_test_multi_actor!();
				assert.ok(fixture.extra_actors.length >= 1, 'multi-actor setup seeded no second actor');
				const t = fixture.fresh_transport();
				const h = fixture.create_session_headers();
				// no `acting`: the account has two actors, so the caller acts as none
				for (const [params, reason] of [
					[{ created_by: fixture.actor.id }, ERROR_CELL_FIND_CREATED_BY_REQUIRES_AUTH],
					[{ shared_with: 'me' }, ERROR_CELL_FIND_SHARED_WITH_REQUIRES_AUTH]
				] as const) {
					const refused = await cross_rpc_call(t, rpc_path, 'cell_find', params, h);
					assert.strictEqual(refused.status, 400, JSON.stringify(params));
					assert.strictEqual(error_reason(refused), reason, JSON.stringify(params));
				}
				// naming an actor, the same filters are served
				for (const params of [{ created_by: fixture.actor.id }, { shared_with: 'me' }]) {
					const served = await cross_rpc_call(
						t,
						rpc_path,
						'cell_find',
						{ ...params, acting: fixture.actor.id },
						h
					);
					assert.ok(served.ok, `${JSON.stringify(params)}: ${JSON.stringify(served.error)}`);
				}
				// and an unfiltered list still serves the account-grain caller as anonymous
				const unfiltered = await cross_rpc_call(t, rpc_path, 'cell_find', {}, h);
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
				// -32602 invalid_params
				assert.strictEqual(bad.error?.code, -32602);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'null-auth cell_find with created_by → invalid_params',
			async () => {
				const fixture = await setup_test();
				const anon = fixture.fresh_transport({ origin: null });
				const bad = await cross_rpc_call(
					anon,
					rpc_path,
					'cell_find',
					{ created_by: fixture.actor.id },
					{}
				);
				assert.ok(!bad.ok, 'anon created_by filter accepted');
				assert.strictEqual(error_reason(bad), 'cell_find_created_by_requires_auth');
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
				// The 404 mask (`lock_editable_cell`) must answer before
				// `reject_kind_in_data` on both spines, so a denied caller gets the
				// answer a missing cell gives.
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

				// The list filter accepts '' on both spines and matches nothing — no
				// cell carries an empty kind.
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
					await cross_rpc_call(t, rpc_path, 'cell_find', { kind: '' }, owner_headers),
					CellFindOutput
				);
				assert.ok(
					!listed.rows.some((c) => c.id === note.id),
					'empty-kind filter matched a non-empty-kind cell'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_crud']),
			'kind length cap: stored whole at the cap; one unit past it is invalid_params on create and find',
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
						await cross_rpc_call(t, rpc_path, 'cell_find', { kind }, owner_headers),
						CellFindOutput
					);
					assert.ok(
						listed.rows.some((c) => c.id === created.id),
						'a kind filter at the cap must match the cell that carries it'
					);
				}

				for (const kind of ['k'.repeat(CELL_KIND_LENGTH_MAX + 1), astral_at_cap + 'k']) {
					for (const [method, params] of [
						['cell_create', { kind, data: {} }],
						['cell_find', { kind }]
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
				const { rows: cells } = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_find',
						{ limit: CELL_FIND_LIMIT_MAX },
						keeper_headers
					),
					CellFindOutput
				);
				assert.ok(
					cells.length < CELL_FIND_LIMIT_MAX,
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
						for (const [original_id, headers, who] of [
							[missing, writer.create_session_headers(), 'a missing cell'],
							[hidden, stranger.create_session_headers(), 'a hidden cell']
						] as const) {
							assert_schema_refusal(
								await cross_rpc_call(
									t,
									rpc_path,
									'cell_clone',
									{ original_id, with_data_patch },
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
							{ original_id: hidden, with_data_patch: { label: 'patched' } },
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
