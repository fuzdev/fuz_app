import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the cell verbs beyond CRUD: `cell_grant_*`,
 * `cell_field_*`, `cell_item_*`, `cell_clone` and `cell_audit_find`, with
 * `cell_find`'s `shared_with` filter and `cell_get`'s relation bundle. The
 * sibling of `describe_cell_crud_cross_tests`.
 *
 * Its grants are actor-shaped. Role-shaped grants are
 * `describe_cell_grant_role_cross_tests`'.
 *
 * Every case is gated on `capabilities.cell_relations`, and the one that deletes
 * accounts on `account_lifecycle` too. The backend must let a non-admin create a
 * root cell. Whatever its other flags say, it must also mount the plain cell verbs,
 * `audit_log_find` and `_testing_drain_effects`.
 *
 * @module
 */

import { describe, assert } from 'vitest';
import type { Schema } from '@fuzdev/fuz_schema/schema.ts';
import {
	fractional_index_between,
	fractional_indices_between
} from '@fuzdev/fuz_util/fractional_index.ts';

import {
	CELL_CLONE_DATA_BYTES_MAX,
	CELL_RELATIONS_BUNDLE_LIMIT,
	ERROR_CELL_CLONE_TOO_LARGE,
	ERROR_CELL_NONCE_SPENT,
	ERROR_CELL_NOT_FOUND,
	ERROR_CELL_REVISION_CONFLICT,
	ERROR_CELL_VISIBILITY_MANAGE_ONLY,
	CellCreateOutput,
	CellDeleteOutput,
	CellUpdateOutput,
	CellCloneOutput,
	CellGetOutput,
	CellFindOutput,
	type CellNonce
} from '../../auth/cell_action_specs.ts';
import { derive_cell_clone_id, derive_cell_create_id } from '../../auth/cell_derived_id.ts';
import {
	ERROR_CELL_GRANT_PRINCIPAL_IS_OWNER,
	CellGrantCreateOutput,
	CellGrantFindOutput,
	CellGrantRevokeOutput
} from '../../auth/cell_grant_action_specs.ts';
import {
	CellFieldRemoveOutput,
	CellFieldFindOutput,
	CellFieldSetOutput
} from '../../auth/cell_field_action_specs.ts';
import {
	CellItemRemoveOutput,
	CellItemInsertOutput,
	CellItemFindOutput,
	CellItemMoveOutput
} from '../../auth/cell_item_action_specs.ts';
import {
	CELL_AUDIT_FIND_LIMIT_MAX,
	CellAuditFindOutput
} from '../../auth/cell_audit_action_specs.ts';
import { CELL_REVISION_MAX } from '../../auth/cell_json_schema.ts';
import { ROLE_ADMIN } from '../../auth/role_schema.ts';
import type { Uuid } from '../../primitive_schemas.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import { JSONRPC_INVALID_PARAMS } from '../../http/jsonrpc.ts';
import { JSONRPC_ERROR_CODES } from '../../http/jsonrpc_errors.ts';
import { MAX_JSON_TOKENS } from '../../http/inbound_budget.ts';
import {
	CELL_RELATION_FIND_LIMIT_DEFAULT,
	CELL_RELATION_FIND_LIMIT_MAX
} from '../../auth/cell_relation_find_limit.ts';
import { find_audit_events } from './audit_cross_helpers.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call, error_reason, expect_output, type RpcResult } from './cross_rpc.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';

/** The nonce of the `cell_clone` cases, fixed so that two backends' transcripts compare. */
const NONCE = '7e2a9d4c1b6f48035a8c0e2d4f6b8190' as CellNonce;

/** Creates a cell over the wire and returns its id. */
const create_cell = async (
	t: FetchTransport,
	rpc_path: string,
	h: Record<string, string>,
	params: { kind?: string; data?: Record<string, unknown>; visibility?: string }
): Promise<string> =>
	expect_output(await cross_rpc_call(t, rpc_path, 'cell_create', params, h), CellCreateOutput).cell
		.id;

/**
 * Links `pub_child` then `priv_child` under `parent`, each as a list item and
 * as a named field. `owner_h` must be able to edit `parent` and view both children.
 */
const wire_children = async (
	t: FetchTransport,
	rpc_path: string,
	owner_h: Record<string, string>,
	parent: string,
	pub_child: string,
	priv_child: string
): Promise<void> => {
	const pos_a = fractional_index_between(null, null, { jitter: false });
	const pos_b = fractional_index_between(pos_a, null, { jitter: false });
	expect_output(
		await cross_rpc_call(
			t,
			rpc_path,
			'cell_item_insert',
			{ list_id: parent, item_id: pub_child, position: pos_a },
			owner_h
		),
		CellItemInsertOutput
	);
	expect_output(
		await cross_rpc_call(
			t,
			rpc_path,
			'cell_item_insert',
			{ list_id: parent, item_id: priv_child, position: pos_b },
			owner_h
		),
		CellItemInsertOutput
	);
	expect_output(
		await cross_rpc_call(
			t,
			rpc_path,
			'cell_field_set',
			{ source_id: parent, name: 'pub_link', target_id: pub_child },
			owner_h
		),
		CellFieldSetOutput
	);
	expect_output(
		await cross_rpc_call(
			t,
			rpc_path,
			'cell_field_set',
			{ source_id: parent, name: 'priv_link', target_id: priv_child },
			owner_h
		),
		CellFieldSetOutput
	);
};

export const describe_cell_relations_cross_tests = (
	options: RpcPathCapabilityGatedCrossSuiteOptions
): void => {
	const { setup_test, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	describe('cell relations parity', () => {
		test_if(
			requires(capabilities, ['cell_relations']),
			'a field or item write moves its cell by updated_at, with revision and updated_by; a removal of nothing and a grant move none',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_relclock_owner' });
				const editor = await fixture.create_account({ username: 'cell_relclock_editor' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const editor_h = editor.create_session_headers();
				const kind = 'relclock_probe';
				const call = async (method: string, params: Record<string, unknown>): Promise<void> => {
					const r = await cross_rpc_call(t, rpc_path, method, params, editor_h);
					assert.ok(r.ok, `${method}: ${JSON.stringify(r.error)}`);
				};
				/** The cells of `kind` newest first by `updated_at`, as the owner reads them. */
				const by_updated_at = async () =>
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_find',
							{ kind, order_by: 'updated_at' },
							owner_h
						),
						CellFindOutput
					).rows;
				const target = await create_cell(t, rpc_path, owner_h, {
					kind: 'note',
					data: {},
					visibility: 'public'
				});
				const [p1, p2] = fractional_indices_between(null, null, 2, { jitter: false });

				// Each case writes to a cell that no write has touched, since wire
				// stamps have second precision, and a newer cell is made after it, so
				// the write alone brings it to the front.
				const cases: ReadonlyArray<{
					what: string;
					revision: number;
					write: (cell: string) => Promise<void>;
				}> = [
					{ what: 'a grant', revision: 0, write: async () => {} },
					{
						what: 'a field set twice to one target',
						revision: 2,
						write: async (source_id) => {
							await call('cell_field_set', { source_id, name: 'tag', target_id: target });
							await call('cell_field_set', { source_id, name: 'tag', target_id: target });
						}
					},
					{
						what: 'a field set and removed',
						revision: 2,
						write: async (source_id) => {
							await call('cell_field_set', { source_id, name: 'tag', target_id: target });
							await call('cell_field_remove', { source_id, name: 'tag' });
						}
					},
					{
						what: 'a missing field removed',
						revision: 0,
						write: (source_id) => call('cell_field_remove', { source_id, name: 'tag' })
					},
					{
						what: 'an item inserted',
						revision: 1,
						write: (list_id) => call('cell_item_insert', { list_id, item_id: target, position: p1 })
					},
					{
						what: 'an item inserted, moved, moved in place and removed',
						revision: 4,
						write: async (list_id) => {
							await call('cell_item_insert', { list_id, item_id: target, position: p1 });
							await call('cell_item_move', { list_id, position: p1, new_position: p2 });
							await call('cell_item_move', { list_id, position: p2, new_position: p2 });
							await call('cell_item_remove', { list_id, position: p2 });
						}
					},
					{
						what: 'a missing item removed',
						revision: 0,
						write: (list_id) => call('cell_item_remove', { list_id, position: p1 })
					}
				];
				for (const { what, revision, write } of cases) {
					const cell = await create_cell(t, rpc_path, owner_h, { kind, data: {} });
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_grant_create',
							{
								cell_id: cell,
								level: 'editor',
								principal: { kind: 'actor', actor_id: editor.actor.id }
							},
							owner_h
						),
						CellGrantCreateOutput
					);
					const newer = await create_cell(t, rpc_path, owner_h, { kind, data: {} });
					await write(cell);
					const [first, second] = await by_updated_at();
					const moves = revision > 0;
					assert.deepStrictEqual(
						[first?.id, second?.id],
						moves ? [cell, newer] : [newer, cell],
						`${what}: the order`
					);
					const row = moves ? first! : second!;
					assert.strictEqual(row.revision, revision, `${what}: revision`);
					assert.strictEqual(row.updated_at !== null, moves, `${what}: updated_at`);
					assert.strictEqual(row.updated_by, moves ? editor.actor.id : null, `${what}: updated_by`);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"a field or item write answers its cell's revision, and at another expected_revision is a 409 that writes nothing",
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_relrev_owner' });
				const editor = await fixture.create_account({ username: 'cell_relrev_editor' });
				const viewer = await fixture.create_account({ username: 'cell_relrev_viewer' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const editor_h = editor.create_session_headers();
				const viewer_h = viewer.create_session_headers();
				const cell = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });
				const target = await create_cell(t, rpc_path, owner_h, {
					kind: 'note',
					data: {},
					visibility: 'public'
				});
				const hidden = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });
				for (const [level, actor_id] of [
					['editor', editor.actor.id],
					['viewer', viewer.actor.id]
				] as const) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_grant_create',
							{ cell_id: cell, level, principal: { kind: 'actor', actor_id } },
							owner_h
						),
						CellGrantCreateOutput
					);
				}
				const [p1, p2] = fractional_indices_between(null, null, 2, { jitter: false });
				const get = async () =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_get', { id: cell }, editor_h),
						CellGetOutput
					);
				const assert_conflict = (r: RpcResult, current_revision: number, label: string): void => {
					assert.strictEqual(r.status, 409, `${label}: ${JSON.stringify(r)}`);
					assert.deepStrictEqual(
						r.error,
						{
							code: JSONRPC_ERROR_CODES.conflict,
							message: 'cell has changed since expected_revision',
							data: { reason: ERROR_CELL_REVISION_CONFLICT, current_revision }
						},
						label
					);
				};

				const field = { source_id: cell, name: 'tag' };
				// each write in turn, and what it adds to the revision
				const writes: ReadonlyArray<
					readonly [
						method: string,
						params: Record<string, unknown>,
						output: Schema<{ revision: number }, any>,
						moves: number,
						what: string
					]
				> = [
					['cell_field_set', { ...field, target_id: target }, CellFieldSetOutput, 1, 'a field set'],
					['cell_field_remove', field, CellFieldRemoveOutput, 1, 'a field removed'],
					['cell_field_remove', field, CellFieldRemoveOutput, 0, 'a missing field removed'],
					[
						'cell_item_insert',
						{ list_id: cell, item_id: target, position: p1 },
						CellItemInsertOutput,
						1,
						'an item inserted'
					],
					[
						'cell_item_move',
						{ list_id: cell, position: p1, new_position: p2 },
						CellItemMoveOutput,
						1,
						'an item moved'
					],
					[
						'cell_item_remove',
						{ list_id: cell, position: p2 },
						CellItemRemoveOutput,
						1,
						'an item removed'
					],
					[
						'cell_item_remove',
						{ list_id: cell, position: p2 },
						CellItemRemoveOutput,
						0,
						'a missing item removed'
					]
				];
				let revision = 0;
				for (const [method, params, output, moves, what] of writes) {
					const write = (expected_revision: unknown, headers: Record<string, string>) =>
						cross_rpc_call(t, rpc_path, method, { ...params, expected_revision }, headers);
					const before = await get();
					for (const bad of [null, -1, CELL_REVISION_MAX + 1, 0.5, '0']) {
						const refused = await write(bad, editor_h);
						const label = `${what}, expected ${JSON.stringify(bad)}`;
						assert.strictEqual(refused.status, 400, label);
						assert.strictEqual(refused.error?.code, JSONRPC_INVALID_PARAMS, label);
						assert.strictEqual(error_reason(refused), undefined, label);
					}
					for (const other of [revision - 1, revision + 1, CELL_REVISION_MAX]) {
						if (other < 0) continue; // no revision is behind a new cell's
						assert_conflict(await write(other, editor_h), revision, `${what}, expected ${other}`);
						// the 404 mask comes first, so a viewer never meets the 409
						const masked = await write(other, viewer_h);
						assert.strictEqual(masked.status, 404, what);
						assert.strictEqual(error_reason(masked), ERROR_CELL_NOT_FOUND, what);
					}
					assert.deepStrictEqual(await get(), before, `${what}: a refused write wrote`);

					const answer = expect_output(await write(revision, editor_h), output);
					revision += moves;
					assert.strictEqual(answer.revision, revision, what);
					assert.strictEqual((await get()).cell.revision, revision, what);
				}

				// without one, the same writes land at any revision and answer it too
				for (const [method, params, output, moves, what] of writes) {
					const answer = expect_output(
						await cross_rpc_call(t, rpc_path, method, params, editor_h),
						output
					);
					revision += moves;
					assert.strictEqual(answer.revision, revision, `${what}, unchecked`);
				}

				// the revision is checked before the write reads anything else: a far
				// end the caller can't view, an empty slot, a manager's visibility
				const later_checks = [
					[
						'cell_field_set',
						{ ...field, target_id: hidden },
						404,
						ERROR_CELL_NOT_FOUND,
						'a hidden target'
					],
					[
						'cell_item_insert',
						{ list_id: cell, item_id: hidden, position: p1 },
						404,
						ERROR_CELL_NOT_FOUND,
						'a hidden item cell'
					],
					[
						'cell_item_move',
						{ list_id: cell, position: p1, new_position: p2 },
						404,
						ERROR_CELL_NOT_FOUND,
						'an empty slot'
					],
					[
						'cell_update',
						{ cell_id: cell, visibility: 'public' },
						403,
						ERROR_CELL_VISIBILITY_MANAGE_ONLY,
						"an editor's visibility change"
					]
				] as const;
				for (const [method, params, status, reason, what] of later_checks) {
					const write = (expected_revision: number) =>
						cross_rpc_call(t, rpc_path, method, { ...params, expected_revision }, editor_h);
					assert_conflict(await write(revision - 1), revision, what);
					const refused = await write(revision);
					assert.strictEqual(refused.status, status, what);
					assert.strictEqual(error_reason(refused), reason, what);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'grant lifecycle: editor grant enables edit; grant_find is manage-tier; revoke drops it',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_grant_owner' });
				const editor = await fixture.create_account({ username: 'cell_grant_editor' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const editor_h = editor.create_session_headers();

				const cell = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, owner_h),
					CellCreateOutput
				).cell;

				// Before the grant the editor can't even see the private cell.
				const pre = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: cell.id, data: { label: 'x' } },
					editor_h
				);
				assert.ok(!pre.ok, 'non-grantee edited a private cell');
				assert.strictEqual(error_reason(pre), 'cell_not_found');

				// Owner (manage-tier) grants the editor an actor-shaped editor grant.
				const grant = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_grant_create',
						{
							cell_id: cell.id,
							level: 'editor',
							principal: { kind: 'actor', actor_id: editor.actor.id }
						},
						owner_h
					),
					CellGrantCreateOutput
				).grant;
				assert.strictEqual(grant.level, 'editor');
				assert.strictEqual(grant.actor_id, editor.actor.id);
				assert.strictEqual(grant.role, null);

				// The editor can now edit content.
				const edited = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id: cell.id, data: { label: 'by editor' } },
						editor_h
					),
					CellUpdateOutput
				);
				assert.strictEqual(edited.cell.updated_by, editor.actor.id);

				// grant_find is manage-tier: owner sees the grant.
				const owner_grants = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_grant_find', { cell_id: cell.id }, owner_h),
					CellGrantFindOutput
				);
				assert.ok(
					owner_grants.rows.some((g) => g.id === grant.id),
					'owner grant_find omitted the grant'
				);

				// The editor (non-manage) gets the IDOR 404 on grant_find.
				const editor_grants = await cross_rpc_call(
					t,
					rpc_path,
					'cell_grant_find',
					{ cell_id: cell.id },
					editor_h
				);
				assert.ok(!editor_grants.ok, 'editor read the grant list');
				assert.strictEqual(error_reason(editor_grants), 'cell_not_found');

				// Revoke and confirm the edit path is gone.
				const revoked = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_grant_revoke', { grant_id: grant.id }, owner_h),
					CellGrantRevokeOutput
				);
				assert.strictEqual(revoked.ok, true);
				const post = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: cell.id, data: { label: 'y' } },
					editor_h
				);
				assert.ok(!post.ok, 'revoked editor still edited');
				assert.strictEqual(error_reason(post), 'cell_not_found');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'a grant naming the owner is refused cell_grant_principal_is_owner, whatever the id case',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_grant_self_owner' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const cell = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, owner_h),
					CellCreateOutput
				).cell;
				// both spines canonicalize the id before comparing it with
				// `created_by`, so the uppercased owner id is the owner too
				for (const actor_id of [owner.actor.id, owner.actor.id.toUpperCase()]) {
					const res = await cross_rpc_call(
						t,
						rpc_path,
						'cell_grant_create',
						{ cell_id: cell.id, level: 'viewer', principal: { kind: 'actor', actor_id } },
						owner_h
					);
					assert.ok(!res.ok, `a grant to the owner must be refused (${actor_id})`);
					assert.strictEqual(error_reason(res), ERROR_CELL_GRANT_PRINCIPAL_IS_OWNER, actor_id);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_relations', 'account_lifecycle']),
			'a grant to a missing or deleted actor is refused 404 actor not found, after the manage mask',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_grant_dead_owner' });
				const stranger = await fixture.create_account({ username: 'cell_grant_dead_stranger' });
				const live = await fixture.create_account({ username: 'cell_grant_dead_live' });
				const gone = await fixture.create_account({ username: 'cell_grant_dead_gone' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const keeper_h = fixture.create_session_headers();
				const NIL = '00000000-0000-0000-0000-000000000000';
				const grant = (cell_id: string, actor_id: string, h: Record<string, string>) =>
					cross_rpc_call(
						t,
						rpc_path,
						'cell_grant_create',
						{ cell_id, level: 'viewer', principal: { kind: 'actor', actor_id } },
						h
					);
				const delete_account = async (account_id: string) =>
					assert.ok(
						(await cross_rpc_call(t, rpc_path, 'account_delete', { account_id }, keeper_h)).ok,
						'the keeper deletes the account'
					);
				const cell = await create_cell(t, rpc_path, owner_h, {
					kind: 'note',
					data: {},
					visibility: 'public'
				});
				await delete_account(gone.account.id);

				const missing = await grant(cell, NIL, owner_h);
				assert.ok(!missing.ok, 'a grant to a missing actor is refused');
				assert.strictEqual(missing.status, 404);
				assert.deepStrictEqual(missing.error, {
					code: JSONRPC_ERROR_CODES.not_found,
					message: 'actor not found'
				});
				const deleted = await grant(cell, gone.actor.id, owner_h);
				assert.strictEqual(deleted.status, missing.status);
				assert.deepStrictEqual(deleted.error, missing.error, 'a deleted actor answers alike');

				// a non-manager meets the cell mask first, whatever the actor
				const masked_live = await grant(cell, live.actor.id, stranger.create_session_headers());
				const masked_nil = await grant(cell, NIL, stranger.create_session_headers());
				assert.strictEqual(masked_live.status, 404);
				assert.strictEqual(error_reason(masked_live), 'cell_not_found');
				assert.strictEqual(masked_nil.status, masked_live.status);
				assert.deepStrictEqual(masked_nil.error, masked_live.error);

				// the actor check precedes the owner check: a deleted owner's actor,
				// on the cell an admin now manages, is a missing actor
				await delete_account(owner.account.id);
				const orphan = await grant(cell, owner.actor.id, keeper_h);
				assert.strictEqual(orphan.status, 404);
				assert.deepStrictEqual(orphan.error, missing.error);

				const granted = await grant(cell, live.actor.id, keeper_h);
				expect_output(granted, CellGrantCreateOutput);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"cell_find shared_with: 'me' lists grant-admitted cells, excludes owned, enriches cell_grants",
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_shared_owner' });
				const viewer = await fixture.create_account({ username: 'cell_shared_viewer' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const viewer_h = viewer.create_session_headers();

				const shared = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });
				// A cell the viewer owns — owner ≠ sharee, so it must NOT appear.
				await create_cell(t, rpc_path, viewer_h, { kind: 'note', data: {} });
				// the control: the owner's, but not granted to the viewer, so a filter that
				// dropped its grant clause would list it
				await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });

				const grant = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_grant_create',
						{
							cell_id: shared,
							level: 'viewer',
							principal: { kind: 'actor', actor_id: viewer.actor.id }
						},
						owner_h
					),
					CellGrantCreateOutput
				).grant;

				const listed = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_find', { shared_with: 'me' }, viewer_h),
					CellFindOutput
				);
				assert.deepStrictEqual(
					listed.rows.map((c) => c.id),
					[shared],
					'shared_with list is not exactly the grant-admitted cell'
				);
				// The enrichment: the caller's own admit grants, keyed by cell id.
				assert.ok(listed.cell_grants, 'shared_with list omitted the cell_grants enrichment');
				const grants = listed.cell_grants[shared];
				assert.ok(grants, 'cell_grants missing the shared cell key');
				assert.strictEqual(grants.length, 1);
				assert.strictEqual(grants[0]!.id, grant.id);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'null-auth cell_find shared_with → cell_find_shared_with_requires_auth',
			async () => {
				const fixture = await setup_test();
				const anon = fixture.fresh_transport({ origin: null });
				const bad = await cross_rpc_call(anon, rpc_path, 'cell_find', { shared_with: 'me' }, {});
				assert.ok(!bad.ok, 'anon shared_with filter accepted');
				assert.strictEqual(error_reason(bad), 'cell_find_shared_with_requires_auth');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"cell_find shared_with other than 'me' → invalid_params",
			async () => {
				const fixture = await setup_test();
				// TS rejects at the schema (`literal('me')`), Rust in the handler
				// guard — both must land on -32602, so a caller can't widen the
				// grant footprint to another actor on either spine.
				const bad = await cross_rpc_call(
					fixture.fresh_transport(),
					rpc_path,
					'cell_find',
					{ shared_with: 'not-me' },
					fixture.create_session_headers()
				);
				assert.ok(!bad.ok, "cell_find accepted a shared_with other than 'me'");
				assert.strictEqual(bad.error?.code, -32602);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'editor-grant holder cannot flip visibility → cell_visibility_manage_only',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_vis_owner' });
				const editor = await fixture.create_account({ username: 'cell_vis_editor' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const editor_h = editor.create_session_headers();

				const cell = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, owner_h),
					CellCreateOutput
				).cell;
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_grant_create',
						{
							cell_id: cell.id,
							level: 'editor',
							principal: { kind: 'actor', actor_id: editor.actor.id }
						},
						owner_h
					),
					CellGrantCreateOutput
				);

				// Content edits pass (editor tier); a visibility write is manage-tier.
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id: cell.id, data: { label: 'ok' } },
						editor_h
					),
					CellUpdateOutput
				);
				const vis = await cross_rpc_call(
					t,
					rpc_path,
					'cell_update',
					{ cell_id: cell.id, visibility: 'public' },
					editor_h
				);
				assert.ok(!vis.ok, 'editor flipped visibility');
				assert.strictEqual(vis.status, 403, `the visibility write: ${JSON.stringify(vis)}`);
				assert.strictEqual(error_reason(vis), 'cell_visibility_manage_only');
				const kept = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_get', { id: cell.id }, owner_h),
					CellGetOutput
				);
				assert.strictEqual(kept.cell.visibility, 'private', 'the refused write changed nothing');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'field set → forward + reverse find → idempotent delete',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_field_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();

				const source = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, h),
					CellCreateOutput
				).cell;
				const target = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, h),
					CellCreateOutput
				).cell;

				const set = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_field_set',
						{ source_id: source.id, name: 'cover', target_id: target.id },
						h
					),
					CellFieldSetOutput
				);
				assert.strictEqual(set.field.name, 'cover');
				assert.strictEqual(set.field.source_id, source.id);
				assert.strictEqual(set.field.target_id, target.id);

				const forward = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_field_find', { source_id: source.id }, h),
					CellFieldFindOutput
				);
				assert.ok(
					forward.rows.some((f) => f.name === 'cover' && f.target_id === target.id),
					'forward field_find missing the field'
				);

				const reverse = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_field_find', { target_id: target.id }, h),
					CellFieldFindOutput
				);
				assert.ok(
					reverse.rows.some((f) => f.source_id === source.id),
					'reverse field_find missing the upfield'
				);

				const del = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_field_remove',
						{ source_id: source.id, name: 'cover' },
						h
					),
					CellFieldRemoveOutput
				);
				assert.strictEqual(del.removed, true);
				const del2 = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_field_remove',
						{ source_id: source.id, name: 'cover' },
						h
					),
					CellFieldRemoveOutput
				);
				assert.strictEqual(del2.removed, false);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'relation finds default to a capped page and honor limit, forward and reverse',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_find_cap_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				// one past the default page, so an omitted limit shows the cap
				const inbound = CELL_RELATION_FIND_LIMIT_DEFAULT + 1;
				const make = async (): Promise<string> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, h),
						CellCreateOutput
					).cell.id;
				const hub = await make();
				const parent = await make();
				const source = await make();
				const positions = fractional_indices_between(null, null, inbound, { jitter: false });
				for (let i = 0; i < inbound; i++) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_item_insert',
							{ list_id: parent, item_id: hub, position: positions[i] },
							h
						),
						CellItemInsertOutput
					);
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_field_set',
							{ source_id: source, name: `link_${i}`, target_id: hub },
							h
						),
						CellFieldSetOutput
					);
				}
				const items = async (params: Record<string, unknown>): Promise<number> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_item_find', params, h),
						CellItemFindOutput
					).rows.length;
				const fields = async (params: Record<string, unknown>): Promise<number> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_field_find', params, h),
						CellFieldFindOutput
					).rows.length;
				for (const [label, count] of [
					['reverse items, no limit', await items({ item_id: hub })],
					['reverse fields, no limit', await fields({ target_id: hub })],
					['forward items, no limit', await items({ list_id: parent })],
					['forward fields, no limit', await fields({ source_id: source })]
				] as const) {
					assert.strictEqual(count, CELL_RELATION_FIND_LIMIT_DEFAULT, label);
				}
				assert.strictEqual(await items({ item_id: hub, limit: 3 }), 3, 'reverse items, limit 3');
				assert.strictEqual(
					await fields({ target_id: hub, limit: 3 }),
					3,
					'reverse fields, limit 3'
				);
				assert.strictEqual(
					await items({ item_id: hub, limit: inbound }),
					inbound,
					'reverse items, limit past the default'
				);
				assert.strictEqual(
					await fields({ target_id: hub, limit: inbound }),
					inbound,
					'reverse fields, limit past the default'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'a relation page is visible edges: hidden ends never crowd out a visible one',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_find_pad_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const anon = fixture.fresh_transport({ origin: null });
				const make = async (visibility: 'public' | 'private'): Promise<string> =>
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_create',
							{ kind: 'note', data: {}, visibility },
							h
						),
						CellCreateOutput
					).cell.id;
				const call = async (method: string, params: Record<string, unknown>) =>
					cross_rpc_call(t, rpc_path, method, params, h);
				// A full default page of private edges, older (and, forward, named
				// earlier) than one public edge, in all four finds.
				const target = await make('public');
				const child = await make('public');
				const source = await make('public');
				const parent = await make('public');
				const padding = CELL_RELATION_FIND_LIMIT_DEFAULT + 1;
				const positions = fractional_indices_between(null, null, padding + 1, { jitter: false });
				for (let i = 0; i <= padding; i++) {
					const end = await make(i < padding ? 'private' : 'public');
					const name = `link_${String(i).padStart(3, '0')}`;
					expect_output(
						await call('cell_field_set', { source_id: end, name: 'link', target_id: target }),
						CellFieldSetOutput
					);
					expect_output(
						await call('cell_item_insert', { list_id: end, item_id: child, position: 'a0' }),
						CellItemInsertOutput
					);
					expect_output(
						await call('cell_field_set', { source_id: source, name, target_id: end }),
						CellFieldSetOutput
					);
					expect_output(
						await call('cell_item_insert', {
							list_id: parent,
							item_id: end,
							position: positions[i]
						}),
						CellItemInsertOutput
					);
				}
				const anon_fields = async (params: Record<string, unknown>) =>
					expect_output(
						await cross_rpc_call(anon, rpc_path, 'cell_field_find', params, {}),
						CellFieldFindOutput
					).rows;
				const anon_items = async (params: Record<string, unknown>) =>
					expect_output(
						await cross_rpc_call(anon, rpc_path, 'cell_item_find', params, {}),
						CellItemFindOutput
					).rows;
				assert.strictEqual(
					(await anon_fields({ target_id: target })).length,
					1,
					'reverse fields: the public source, past a page of private ones'
				);
				assert.strictEqual(
					(await anon_items({ item_id: child })).length,
					1,
					'reverse items: the public list, past a page of private ones'
				);
				assert.strictEqual(
					(await anon_fields({ source_id: source })).length,
					1,
					'forward fields: the public target, past a page of private ones'
				);
				assert.strictEqual(
					(await anon_items({ list_id: parent })).length,
					1,
					'forward items: the public item, past a page of private ones'
				);
				// the owner views every end: a full default page
				const owned = expect_output(
					await call('cell_field_find', { target_id: target }),
					CellFieldFindOutput
				).rows;
				assert.strictEqual(owned.length, CELL_RELATION_FIND_LIMIT_DEFAULT, "the owner's page");
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"cell_get's bundle counts viewable edges: hidden ones neither crowd nor truncate",
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_bundle_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const anon = fixture.fresh_transport({ origin: null });
				const parent = await create_cell(t, rpc_path, h, { data: {}, visibility: 'public' });
				const hidden = await create_cell(t, rpc_path, h, { data: {}, visibility: 'private' });
				const shown = await create_cell(t, rpc_path, h, { data: {}, visibility: 'public' });
				// past the bundle's limit of hidden edges, each ahead of the one
				// visible edge in order, then that edge
				const hidden_count = CELL_RELATIONS_BUNDLE_LIMIT + 1;
				const link = async (key: string, end: string): Promise<void> => {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_item_insert',
							{ list_id: parent, item_id: end, position: key },
							h
						),
						CellItemInsertOutput
					);
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_field_set',
							{ source_id: parent, name: key, target_id: end },
							h
						),
						CellFieldSetOutput
					);
				};
				for (let i = 0; i < hidden_count; i++) {
					await link(`a${String(i).padStart(6, '0')}`, hidden);
				}
				await link('b0', shown);
				const get = async (transport: FetchTransport, headers: Record<string, string>) =>
					expect_output(
						await cross_rpc_call(transport, rpc_path, 'cell_get', { id: parent }, headers),
						CellGetOutput
					);
				const seen = await get(anon, {});
				assert.deepStrictEqual(
					seen.items.map((i) => i.item_id),
					[shown],
					'the visible item, past the hidden ones'
				);
				assert.deepStrictEqual(
					seen.fields.map((f) => f.target_id),
					[shown],
					'the visible field, past the hidden ones'
				);
				assert.strictEqual(seen.items_truncated, false, 'hidden items do not count');
				assert.strictEqual(seen.fields_truncated, false, 'hidden fields do not count');
				// the owner views every far end: past the limit, so truncated
				const owned = await get(t, h);
				assert.strictEqual(owned.items.length, CELL_RELATIONS_BUNDLE_LIMIT);
				assert.strictEqual(owned.fields.length, CELL_RELATIONS_BUNDLE_LIMIT);
				assert.strictEqual(owned.items_truncated, true);
				assert.strictEqual(owned.fields_truncated, true);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'relation finds and grants page by cursor: bytewise keys, edges oldest first, each far end once',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_page_owner' });
				const reader = await fixture.create_account({ username: 'cell_page_reader' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const rh = reader.create_session_headers();
				const make = async (visibility: 'public' | 'private'): Promise<string> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', { data: {}, visibility }, h),
						CellCreateOutput
					).cell.id;
				const call = async (method: string, params: Record<string, unknown>) =>
					cross_rpc_call(t, rpc_path, method, params, h);
				const parent = await make('public');
				const child = await make('public');
				const hidden = await make('private');
				// mixed case: bytewise `B Z Zz a a0`, where a locale sorts `a` first
				for (const position of ['a0', 'Zz', 'a', 'B', 'Z']) {
					expect_output(
						await call('cell_item_insert', { list_id: parent, item_id: child, position }),
						CellItemInsertOutput
					);
				}
				expect_output(
					await call('cell_item_insert', { list_id: parent, item_id: hidden, position: '0a' }),
					CellItemInsertOutput
				);
				const positions: Array<string> = [];
				const cursors: Array<string> = [];
				let cursor: string | null = null;
				do {
					const page: CellItemFindOutput = expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_item_find',
							{ list_id: parent, limit: 2, cursor, with_cells: true },
							rh
						),
						CellItemFindOutput
					);
					positions.push(...page.rows.map((i) => i.position));
					// the hidden child is no item and no cell; the shown one once
					assert.deepStrictEqual(
						page.cells?.map((c) => c.id),
						[child]
					);
					assert.strictEqual(page.cells?.[0]?.grant_count, null, 'below manage');
					cursor = page.next_cursor;
					if (cursor !== null) cursors.push(cursor);
				} while (cursor !== null);
				assert.deepStrictEqual(positions, ['B', 'Z', 'Zz', 'a', 'a0']);
				assert.deepStrictEqual(cursors, ['v1.item_pa.Z', 'v1.item_pa.a']);
				// reverse: oldest first, a cursor carrying the edge
				const other = await make('public');
				expect_output(
					await call('cell_item_insert', { list_id: other, item_id: child, position: 'm' }),
					CellItemInsertOutput
				);
				const first = expect_output(
					await call('cell_item_find', { item_id: child, limit: 5 }),
					CellItemFindOutput
				);
				assert.ok(first.next_cursor?.startsWith('v1.item_ca.'), String(first.next_cursor));
				assert.deepStrictEqual(
					first.rows.map((i) => i.list_id),
					Array(5).fill(parent)
				);
				const rest = expect_output(
					await call('cell_item_find', { item_id: child, limit: 5, cursor: first.next_cursor }),
					CellItemFindOutput
				);
				assert.deepStrictEqual(
					rest.rows.map((i) => [i.list_id, i.position]),
					[[other, 'm']]
				);
				assert.strictEqual(rest.next_cursor, null);
				const crossed = await call('cell_item_find', {
					list_id: parent,
					cursor: first.next_cursor
				});
				assert.strictEqual(error_reason(crossed), 'cursor_invalid');
				// fields: underscores sort bytewise
				for (const name of ['b', 'aa', 'a_b', 'a']) {
					expect_output(
						await call('cell_field_set', { source_id: parent, name, target_id: child }),
						CellFieldSetOutput
					);
				}
				const names: Array<string> = [];
				cursor = null;
				do {
					const page: CellFieldFindOutput = expect_output(
						await call('cell_field_find', { source_id: parent, limit: 3, cursor }),
						CellFieldFindOutput
					);
					names.push(...page.rows.map((f) => f.name));
					cursor = page.next_cursor;
				} while (cursor !== null);
				assert.deepStrictEqual(names, ['a', 'a_b', 'aa', 'b']);
				// grants: a page of two over three grants
				for (const account of [reader]) {
					expect_output(
						await call('cell_grant_create', {
							cell_id: hidden,
							level: 'viewer',
							principal: { kind: 'actor', actor_id: account.actor.id }
						}),
						CellGrantCreateOutput
					);
				}
				for (let i = 0; i < 2; i++) {
					const grantee = await fixture.create_account({ username: `cell_page_grantee_${i}` });
					expect_output(
						await call('cell_grant_create', {
							cell_id: hidden,
							level: 'viewer',
							principal: { kind: 'actor', actor_id: grantee.actor.id }
						}),
						CellGrantCreateOutput
					);
				}
				const grants_first = expect_output(
					await call('cell_grant_find', { cell_id: hidden, limit: 2 }),
					CellGrantFindOutput
				);
				assert.strictEqual(grants_first.rows.length, 2);
				assert.ok(grants_first.next_cursor?.startsWith('v1.grant_ca.'));
				const grants_rest = expect_output(
					await call('cell_grant_find', {
						cell_id: hidden,
						limit: 2,
						cursor: grants_first.next_cursor
					}),
					CellGrantFindOutput
				);
				assert.strictEqual(grants_rest.rows.length, 1);
				assert.strictEqual(grants_rest.next_cursor, null);
				assert.strictEqual(
					new Set([...grants_first.rows, ...grants_rest.rows].map((g) => g.id)).size,
					3
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'relation-find limit: out-of-range and mistyped values refused alike, forward and reverse',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_find_limit_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const cell = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, h),
					CellCreateOutput
				).cell.id;
				const directions: Array<readonly [string, Record<string, unknown>]> = [
					['cell_field_find', { source_id: cell }],
					['cell_field_find', { target_id: cell }],
					['cell_item_find', { list_id: cell }],
					['cell_item_find', { item_id: cell }]
				];
				for (const [method, base] of directions) {
					for (const limit of [0, -1, 1.5, CELL_RELATION_FIND_LIMIT_MAX + 1, null, '5']) {
						const res = await cross_rpc_call(t, rpc_path, method, { ...base, limit }, h);
						const label = `${method} ${JSON.stringify(base)} limit ${JSON.stringify(limit)}`;
						assert.ok(!res.ok, `${label} must be refused`);
						assert.strictEqual(res.error?.code, JSONRPC_INVALID_PARAMS, label);
						assert.strictEqual(error_reason(res), undefined, label);
					}
					for (const limit of [1, CELL_RELATION_FIND_LIMIT_MAX]) {
						const res = await cross_rpc_call(t, rpc_path, method, { ...base, limit }, h);
						assert.ok(res.ok, `${method} ${JSON.stringify(base)} limit ${limit}`);
					}
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'reverse relation finds read oldest edge first, so a page of one is the oldest',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_find_order_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const make = async (): Promise<string> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, h),
						CellCreateOutput
					).cell.id;
				const hub = await make();
				// each edge its own call, so each has its own `created_at`, in order
				const ends = [await make(), await make(), await make()];
				for (const end of ends) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_item_insert',
							{ list_id: end, item_id: hub, position: 'a0' },
							h
						),
						CellItemInsertOutput
					);
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_field_set',
							{ source_id: end, name: 'link', target_id: hub },
							h
						),
						CellFieldSetOutput
					);
				}
				const parents = async (limit?: number) =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_item_find', { item_id: hub, limit }, h),
						CellItemFindOutput
					).rows.map((i) => i.list_id);
				const sources = async (limit?: number) =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_field_find', { target_id: hub, limit }, h),
						CellFieldFindOutput
					).rows.map((f) => f.source_id);
				assert.deepStrictEqual(await parents(), ends, 'reverse items, oldest first');
				assert.deepStrictEqual(await parents(1), [ends[0]], 'reverse items, a page of one');
				assert.deepStrictEqual(await sources(), ends, 'reverse fields, oldest first');
				assert.deepStrictEqual(await sources(1), [ends[0]], 'reverse fields, a page of one');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'with_cells ends the page where its cells stop fitting',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_with_cells_bytes' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				// `1e300` is written out in digits in a page's weight, so two of these fit
				// a page and three don't
				const data = { n: Array.from({ length: 3000 }, () => 1e300) };
				const insert = async (list_id: string, item_id: string, position: string) => {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_item_insert',
							{ list_id, item_id, position },
							h
						),
						CellItemInsertOutput
					);
				};
				const link = async (source_id: string, name: string, target_id: string) => {
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_field_set', { source_id, name, target_id }, h),
						CellFieldSetOutput
					);
				};
				/** Every page as its edges' far ends beside its cells' ids. */
				const pages_of = async <T extends { next_cursor: string | null }>(
					method: string,
					output: Schema<T>,
					params: Record<string, unknown>,
					to_ids: (out: T) => { edges: Array<string>; cells: Array<string> | undefined }
				) => {
					const pages: Array<ReturnType<typeof to_ids>> = [];
					let cursor: string | null = null;
					do {
						const out: T = expect_output(
							await cross_rpc_call(t, rpc_path, method, { ...params, cursor }, h),
							output
						);
						pages.push(to_ids(out));
						cursor = out.next_cursor;
						assert.ok(pages.length <= 20, 'paging never ends');
					} while (cursor !== null);
					return pages;
				};

				// `hub` names each heavy cell and each names `leaf`, as an item and as a
				// field, so every direction has the same five far ends in the same order
				const hub = await create_cell(t, rpc_path, h, { data: {} });
				const leaf = await create_cell(t, rpc_path, h, { data: {} });
				const heavy: Array<string> = [];
				const positions = fractional_indices_between(null, null, 5, { jitter: false });
				for (const [i, position] of positions.entries()) {
					const id = await create_cell(t, rpc_path, h, { data });
					heavy.push(id);
					await insert(hub, id, position);
					await link(hub, `f${i}`, id);
					await insert(id, leaf, position);
					await link(id, 'link', leaf);
				}
				const items_page = (far: 'item_id' | 'list_id') => (params: Record<string, unknown>) =>
					pages_of('cell_item_find', CellItemFindOutput, params, (out) => ({
						edges: out.rows.map((r) => r[far]),
						cells: out.cells?.map((c) => c.id)
					}));
				const fields_page = (far: 'target_id' | 'source_id') => (params: Record<string, unknown>) =>
					pages_of('cell_field_find', CellFieldFindOutput, params, (out) => ({
						edges: out.rows.map((r) => r[far]),
						cells: out.cells?.map((c) => c.id)
					}));
				for (const [label, pages, params] of [
					['forward items', items_page('item_id'), { list_id: hub }],
					['reverse items', items_page('list_id'), { item_id: leaf }],
					['forward fields', fields_page('target_id'), { source_id: hub }],
					['reverse fields', fields_page('source_id'), { target_id: leaf }]
				] as const) {
					const tiled = (...pages: Array<Array<string>>) =>
						pages.map((ids) => ({ edges: ids, cells: ids }));
					assert.deepStrictEqual(
						await pages({ ...params, with_cells: true }),
						tiled(heavy.slice(0, 2), heavy.slice(2, 4), heavy.slice(4)),
						label
					);
					assert.deepStrictEqual(
						await pages({ ...params, with_cells: true, limit: 1 }),
						tiled(...heavy.map((id) => [id])),
						`${label}: a limit under the bound`
					);
					assert.deepStrictEqual(
						await pages(params),
						[{ edges: heavy, cells: undefined }],
						`${label}: without the cells`
					);
				}

				// a cell past the bound is a page of its own, and is answered whole
				const huge_data = { n: Array.from({ length: 16_000 }, () => 1e300) };
				const huge = await create_cell(t, rpc_path, h, { data: huge_data });
				const small = await create_cell(t, rpc_path, h, { data: { s: 'é"' } });
				const mixed = await create_cell(t, rpc_path, h, { data: {} });
				await link(mixed, 'a', huge);
				await link(mixed, 'b', small);
				assert.deepStrictEqual(
					await pages_of(
						'cell_field_find',
						CellFieldFindOutput,
						{ source_id: mixed, with_cells: true },
						(out) => ({
							edges: out.rows.map((r) => r.target_id),
							cells: out.cells?.map((c) => JSON.stringify(c.data))
						})
					),
					[
						{ edges: [huge], cells: [JSON.stringify(huge_data)] },
						{ edges: [small], cells: [JSON.stringify({ s: 'é"' })] }
					],
					'a cell past the bound'
				);

				// two fields naming one cell weigh it once
				const [x, y, z] = heavy as [string, string, string];
				const twice = await create_cell(t, rpc_path, h, { data: {} });
				for (const [name, target] of [
					['a', x],
					['b', x],
					['c', y],
					['d', z],
					['e', x]
				] as const) {
					await link(twice, name, target);
				}
				assert.deepStrictEqual(
					await fields_page('target_id')({ source_id: twice, with_cells: true }),
					[
						{ edges: [x, x, y], cells: [x, y] },
						{ edges: [z, x], cells: [z, x] }
					],
					'a cell named twice'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'item insert → ordered forward + reverse find → move → idempotent remove',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_item_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();

				const make = async (): Promise<string> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, h),
						CellCreateOutput
					).cell.id;
				const parent = await make();
				const child_a = await make();
				const child_b = await make();

				const pos_a = fractional_index_between(null, null, { jitter: false });
				const ins_a = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_insert',
						{ list_id: parent, item_id: child_a, position: pos_a },
						h
					),
					CellItemInsertOutput
				);
				assert.strictEqual(ins_a.item.item_id, child_a);

				const pos_b = fractional_index_between(pos_a, null, { jitter: false });
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_insert',
						{ list_id: parent, item_id: child_b, position: pos_b },
						h
					),
					CellItemInsertOutput
				);

				// Forward find is lex-ordered by position; child_a (pos_a < pos_b) first.
				const forward = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_item_find', { list_id: parent }, h),
					CellItemFindOutput
				);
				assert.strictEqual(forward.rows.length, 2);
				assert.strictEqual(forward.rows[0]!.item_id, child_a);
				assert.strictEqual(forward.rows[1]!.item_id, child_b);

				// Reverse find — which parents contain child_a.
				const reverse = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_item_find', { item_id: child_a }, h),
					CellItemFindOutput
				);
				assert.ok(
					reverse.rows.some((i) => i.list_id === parent),
					'reverse item find missing the list'
				);

				// Move child_b ahead of child_a.
				const new_pos = fractional_index_between(null, pos_a, { jitter: false });
				const moved = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_move',
						{ list_id: parent, position: pos_b, new_position: new_pos },
						h
					),
					CellItemMoveOutput
				);
				assert.strictEqual(moved.item.position, new_pos);
				assert.strictEqual(moved.item.item_id, child_b);

				// Idempotent delete on the slot key.
				const del = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_remove',
						{ list_id: parent, position: pos_a },
						h
					),
					CellItemRemoveOutput
				);
				assert.strictEqual(del.removed, true);
				const del2 = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_remove',
						{ list_id: parent, position: pos_a },
						h
					),
					CellItemRemoveOutput
				);
				assert.strictEqual(del2.removed, false);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'a taken item position → invalid_params cell_item_position_taken, on insert and on move',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_item_taken' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const make = async (): Promise<string> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, h),
						CellCreateOutput
					).cell.id;
				const parent = await make();
				const child_a = await make();
				const child_b = await make();
				const child_c = await make();
				const pos_a = fractional_index_between(null, null, { jitter: false });
				const pos_b = fractional_index_between(pos_a, null, { jitter: false });
				for (const [item_id, position] of [
					[child_a, pos_a],
					[child_b, pos_b]
				] as const) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_item_insert',
							{ list_id: parent, item_id, position },
							h
						),
						CellItemInsertOutput
					);
				}
				const refusals = {
					insert: await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_insert',
						{ list_id: parent, item_id: child_c, position: pos_a },
						h
					),
					move: await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_move',
						{ list_id: parent, position: pos_b, new_position: pos_a },
						h
					)
				};
				for (const [label, refused] of Object.entries(refusals)) {
					assert.ok(!refused.ok, `${label} onto a taken position succeeded`);
					assert.strictEqual(refused.error?.code, JSONRPC_INVALID_PARAMS, `${label}: code`);
					assert.strictEqual(error_reason(refused), 'cell_item_position_taken', `${label}: reason`);
				}
				// neither refusal added or moved a row
				const items = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_item_find', { list_id: parent }, h),
					CellItemFindOutput
				).rows;
				assert.deepStrictEqual(
					items.map((item) => [item.position, item.item_id]),
					[
						[pos_a, child_a],
						[pos_b, child_b]
					]
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'clone: shallow shares edges; deep clones children',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_clone_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();

				const make = async (label?: string): Promise<string> =>
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_create',
							{ kind: 'note', data: { ...(label === undefined ? {} : { label }) } },
							h
						),
						CellCreateOutput
					).cell.id;

				const source = await make('orig');
				const child = await make('child');
				const field_target = await make('target');
				const child_pos = fractional_index_between(null, null, { jitter: false });
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_insert',
						{ list_id: source, item_id: child, position: child_pos },
						h
					),
					CellItemInsertOutput
				);
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_field_set',
						{ source_id: source, name: 'link', target_id: field_target },
						h
					),
					CellFieldSetOutput
				);

				// Shallow clone: a new cell the caller owns, whose item edge shares the
				// same item_id and field edge the same target_id.
				const shallow = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_clone', { original_id: source }, h),
					CellCloneOutput
				).cell;
				assert.notStrictEqual(shallow.id, source);
				assert.strictEqual(shallow.created_by, owner.actor.id);
				assert.strictEqual(shallow.path, null);

				const shallow_items = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_item_find', { list_id: shallow.id }, h),
					CellItemFindOutput
				);
				assert.strictEqual(shallow_items.rows.length, 1);
				assert.strictEqual(
					shallow_items.rows[0]!.item_id,
					child,
					'shallow clone re-pointed the child'
				);

				const shallow_fields = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_field_find', { source_id: shallow.id }, h),
					CellFieldFindOutput
				);
				assert.strictEqual(shallow_fields.rows.length, 1);
				assert.strictEqual(shallow_fields.rows[0]!.target_id, field_target);

				// Deep clone: the child edge points at a NEW cloned cell, not the
				// original child; the field edge still shares the target.
				const deep = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_clone', { original_id: source, deep: true }, h),
					CellCloneOutput
				).cell;
				const deep_items = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_item_find', { list_id: deep.id }, h),
					CellItemFindOutput
				);
				assert.strictEqual(deep_items.rows.length, 1);
				assert.notStrictEqual(
					deep_items.rows[0]!.item_id,
					child,
					'deep clone reused the original child'
				);
				const deep_fields = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_field_find', { source_id: deep.id }, h),
					CellFieldFindOutput
				);
				assert.strictEqual(deep_fields.rows.length, 1);
				assert.strictEqual(deep_fields.rows[0]!.target_id, field_target);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'clone: every cell a clone of public cells writes is private, shallow and deep',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_clone_priv_owner' });
				const cloner = await fixture.create_account({ username: 'cell_clone_priv_cloner' });
				const admin = await fixture.create_account({
					username: 'cell_clone_priv_admin',
					roles: [ROLE_ADMIN]
				});
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const cloner_h = cloner.create_session_headers();
				const params = { kind: 'note', data: {}, visibility: 'public' };
				const source = await create_cell(t, rpc_path, owner_h, params);
				// told apart by its kind: a deep clone's two cells share a `created_at`
				const child = await create_cell(t, rpc_path, owner_h, { ...params, kind: 'note_item' });
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_insert',
						{
							list_id: source,
							item_id: child,
							position: fractional_index_between(null, null, { jitter: false })
						},
						owner_h
					),
					CellItemInsertOutput
				);
				const visibility_of = async (
					id: string,
					headers: Record<string, string>
				): Promise<string> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_get', { id }, headers),
						CellGetOutput
					).cell.visibility;
				// the source's own owner and a global admin get no other default
				for (const [who, h] of [
					['another account', cloner_h],
					['the owner', owner_h],
					['an admin', admin.create_session_headers()]
				] as const) {
					for (const deep of [undefined, false, true]) {
						const { cell } = expect_output(
							await cross_rpc_call(t, rpc_path, 'cell_clone', { original_id: source, deep }, h),
							CellCloneOutput
						);
						assert.strictEqual(cell.visibility, 'private', `${who}: the answer, deep ${deep}`);
						assert.strictEqual(
							await visibility_of(cell.id, h),
							'private',
							`${who}: the root, deep ${deep}`
						);
						const { rows } = expect_output(
							await cross_rpc_call(t, rpc_path, 'cell_item_find', { list_id: cell.id }, h),
							CellItemFindOutput
						);
						assert.strictEqual(rows.length, 1);
						// a shallow clone's item is the source's own, still public
						assert.strictEqual(rows[0]!.item_id === child, deep !== true);
						assert.strictEqual(
							await visibility_of(rows[0]!.item_id, h),
							deep === true ? 'private' : 'public',
							`${who}: the item, deep ${deep}`
						);
					}
				}
				assert.strictEqual(
					await visibility_of(source, owner_h),
					'public',
					'the source is left alone'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'a cell_clone resent with its nonce answers the clone the first one made and writes nothing',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_clone_nonce_owner' });
				const cloner = await fixture.create_account({ username: 'cell_clone_nonce_cloner' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const cloner_h = cloner.create_session_headers();
				const kind = 'clone_nonce_probe';
				const item_kind = 'clone_nonce_item';
				const params = { kind, data: { label: 'v0' }, visibility: 'public' };
				const source = await create_cell(t, rpc_path, owner_h, params);
				const other_source = await create_cell(t, rpc_path, owner_h, params);
				const pub_child = await create_cell(t, rpc_path, owner_h, { ...params, kind: item_kind });
				const priv_child = await create_cell(t, rpc_path, owner_h, { kind: item_kind, data: {} });
				await wire_children(t, rpc_path, owner_h, source, pub_child, priv_child);
				const send = (
					clone_params: Record<string, unknown>,
					headers: Record<string, string> = cloner_h
				) => cross_rpc_call(t, rpc_path, 'cell_clone', clone_params, headers);
				const clone = async (
					clone_params: Record<string, unknown>,
					headers: Record<string, string> = cloner_h
				) => expect_output(await send(clone_params, headers), CellCloneOutput);
				const items_of = async (list_id: string) =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_item_find', { list_id }, cloner_h),
						CellItemFindOutput
					).rows;
				// a kind at a time: a deep clone's cells share a `created_at`, so the order
				// of its root and its item is their random ids'
				const cells_of_cloner = async (): Promise<Array<Array<string>>> => {
					const by_kind: Array<Array<string>> = [];
					for (const k of [kind, item_kind]) {
						const { rows } = expect_output(
							await cross_rpc_call(
								t,
								rpc_path,
								'cell_find',
								{ created_by: cloner.actor.id, kind: k },
								cloner_h
							),
							CellFindOutput
						);
						by_kind.push(rows.map((c) => c.id));
					}
					return by_kind;
				};

				// no nonce: two clones
				const plain = await clone({ original_id: source });
				assert.strictEqual(plain.created, true);
				const plain_again = await clone({ original_id: source });
				assert.strictEqual(plain_again.created, true);
				assert.notStrictEqual(plain_again.cell.id, plain.cell.id);

				const request = { original_id: source, deep: true, nonce: NONCE };
				const first = await clone(request);
				assert.strictEqual(first.created, true);
				assert.strictEqual(
					first.cell.id,
					derive_cell_clone_id(cloner.actor.id, source as Uuid, NONCE),
					'the id a client derives'
				);
				const items = await items_of(first.cell.id);
				assert.strictEqual(items.length, 1);
				const cells = await cells_of_cloner();
				assert.deepStrictEqual(
					cells.map((ids) => ids.length),
					[3, 1]
				);

				// each past the grammar; the last is refused of a clone that isn't a repeat
				for (const repeat of [
					request,
					{ original_id: source.toUpperCase(), deep: true, nonce: NONCE },
					{ original_id: source, nonce: NONCE },
					{ ...request, with_data_patch: { label: 'v1' } },
					{ ...request, with_data_patch: { kind } }
				]) {
					assert.deepStrictEqual(
						await clone(repeat),
						{ cell: first.cell, created: false },
						JSON.stringify(repeat)
					);
				}
				assert.deepStrictEqual(await items_of(first.cell.id), items, 'no item copied again');
				assert.deepStrictEqual(await cells_of_cloner(), cells, 'a repeat makes no cell');

				// the same nonce of another source, of another actor, and on a create
				const of_other = await clone({ original_id: other_source, nonce: NONCE });
				assert.strictEqual(of_other.created, true);
				assert.notStrictEqual(of_other.cell.id, first.cell.id);
				const by_other = await clone(request, owner_h);
				assert.strictEqual(by_other.created, true);
				assert.notStrictEqual(by_other.cell.id, first.cell.id);
				const create_params = { kind, data: {}, nonce: NONCE };
				for (const created of [true, false]) {
					const r = expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_create', create_params, cloner_h),
						CellCreateOutput
					);
					assert.strictEqual(r.created, created);
					assert.strictEqual(r.cell.id, derive_cell_create_id(cloner.actor.id, NONCE));
				}

				// one audit row a cell made, and none a repeat
				for (const [event_type, key, id] of [
					['cell_clone', 'new_id', first.cell.id],
					['cell_create', 'cell_id', derive_cell_create_id(cloner.actor.id, NONCE)]
				] as const) {
					const events = await find_audit_events(fixture, { event_type }, rpc_path);
					assert.strictEqual(
						events.filter((e) => (e.metadata as Record<string, unknown> | null)?.[key] === id)
							.length,
						1,
						event_type
					);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'a cell_clone resent after its source was hidden or deleted answers the clone, and 409 cell_nonce_spent once the clone is deleted',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_clone_spent_owner' });
				const cloner = await fixture.create_account({ username: 'cell_clone_spent_cloner' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const cloner_h = cloner.create_session_headers();
				const original_id = await create_cell(t, rpc_path, owner_h, {
					kind: 'note',
					data: {},
					visibility: 'public'
				});
				const clone = (params: Record<string, unknown> = { nonce: NONCE }) =>
					cross_rpc_call(t, rpc_path, 'cell_clone', { original_id, ...params }, cloner_h);
				for (const nonce of [null, '', NONCE.slice(1), `${NONCE}0`, NONCE.toUpperCase(), 0]) {
					const refused = await clone({ nonce });
					assert.strictEqual(refused.status, 400, JSON.stringify(nonce));
					assert.strictEqual(refused.error?.code, JSONRPC_INVALID_PARAMS, JSON.stringify(nonce));
					assert.strictEqual(error_reason(refused), undefined, JSON.stringify(nonce));
				}
				const { cell } = expect_output(await clone(), CellCloneOutput);

				for (const [method, params, schema] of [
					['cell_update', { cell_id: original_id, visibility: 'private' }, CellUpdateOutput],
					['cell_delete', { cell_id: original_id }, CellDeleteOutput]
				] as const) {
					const changed = await cross_rpc_call(t, rpc_path, method, params, owner_h);
					expect_output<unknown>(changed, schema);
					assert.deepStrictEqual(
						expect_output(await clone(), CellCloneOutput),
						{ cell, created: false },
						`after the source's ${method}`
					);
					const missing = await clone({});
					assert.strictEqual(missing.status, 404, method);
					assert.strictEqual(error_reason(missing), ERROR_CELL_NOT_FOUND, method);
				}

				expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_delete', { cell_id: cell.id }, cloner_h),
					CellDeleteOutput
				);
				const spent = await clone();
				assert.strictEqual(spent.status, 409, JSON.stringify(spent));
				assert.deepStrictEqual(spent.error, {
					code: JSONRPC_ERROR_CODES.conflict,
					message: 'cell nonce is already used',
					data: { reason: ERROR_CELL_NONCE_SPENT }
				});
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'clone: refuses past the byte bound, weighing the patched root and each viewable item',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_clone_bound_owner' });
				const cloner = await fixture.create_account({ username: 'cell_clone_bound_cloner' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const cloner_h = cloner.create_session_headers();

				const source = await create_cell(t, rpc_path, owner_h, {
					kind: 'note',
					data: {},
					visibility: 'public'
				});
				// private, so the cloner's copy leaves it out
				const parts = Array.from({ length: Math.ceil(CELL_CLONE_DATA_BYTES_MAX / 2 / 2000) }, () =>
					'x'.repeat(2000)
				);
				const heavy = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: { parts } });
				const first = fractional_index_between(null, null, { jitter: false });
				const second = fractional_index_between(first, null, { jitter: false });
				const insert_at = async (position: string): Promise<void> => {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_item_insert',
							{ list_id: source, item_id: heavy, position },
							owner_h
						),
						CellItemInsertOutput
					);
				};
				const clone = (
					h: Record<string, string>,
					deep: boolean,
					with_data_patch?: Record<string, unknown>
				) =>
					cross_rpc_call(
						t,
						rpc_path,
						'cell_clone',
						{ original_id: source, deep, ...(with_data_patch && { with_data_patch }) },
						h
					);
				const assert_refused = (r: Awaited<ReturnType<typeof clone>>): void => {
					assert.ok(!r.ok, 'a clone past the byte bound was admitted');
					assert.strictEqual(r.status, 400);
					assert.strictEqual(error_reason(r), ERROR_CELL_CLONE_TOO_LARGE);
				};

				await insert_at(first);
				expect_output(await clone(owner_h, true), CellCloneOutput);

				// the root and the children share one total: each half fits alone
				assert_refused(await clone(owner_h, true, { more: parts }));

				await insert_at(second);
				assert_refused(await clone(owner_h, true));

				expect_output(await clone(owner_h, false), CellCloneOutput);
				expect_output(await clone(cloner_h, true), CellCloneOutput);

				const patched = (original_id: string, key: string) =>
					cross_rpc_call(
						t,
						rpc_path,
						'cell_clone',
						{ original_id, with_data_patch: { [key]: parts } },
						owner_h
					);
				const grown = expect_output(await patched(source, 'one'), CellCloneOutput).cell;
				assert_refused(await patched(grown.id, 'two'));
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'audit_find is admin-only: an admin reads the timeline; owner, editor, viewer and stranger get the 404 a missing id gets',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_audit_owner' });
				const editor = await fixture.create_account({ username: 'cell_audit_editor' });
				const viewer = await fixture.create_account({ username: 'cell_audit_viewer' });
				const stranger = await fixture.create_account({ username: 'cell_audit_stranger' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				// The keeper holds [keeper, admin], so its headers are the admin probe.
				const admin_h = fixture.create_session_headers();

				// public, so the stranger views it too: no level below admin reads the timeline
				const cell_id = await create_cell(t, rpc_path, owner_h, {
					kind: 'note',
					data: {},
					visibility: 'public'
				});
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id, data: { label: 'v2' } },
						owner_h
					),
					CellUpdateOutput
				);
				for (const [account, level] of [
					[editor, 'editor'],
					[viewer, 'viewer']
				] as const) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_grant_create',
							{ cell_id, level, principal: { kind: 'actor', actor_id: account.actor.id } },
							owner_h
						),
						CellGrantCreateOutput
					);
				}

				// The admin reads the timeline.
				const timeline = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_audit_find', { cell_id }, admin_h),
					CellAuditFindOutput
				);
				assert.ok(
					timeline.events.some((e) => e.event_type === 'cell_create'),
					'audit timeline missing the create event'
				);
				assert.ok(
					timeline.events.some((e) => e.event_type === 'cell_update'),
					'audit timeline missing the update event'
				);

				// A missing id's answer, the shape every refusal below must match.
				const NIL = '00000000-0000-0000-0000-000000000000';
				const miss = await cross_rpc_call(
					t,
					rpc_path,
					'cell_audit_find',
					{ cell_id: NIL },
					admin_h
				);
				assert.ok(!miss.ok, 'an admin read a missing cell');
				assert.strictEqual(error_reason(miss), 'cell_not_found');
				const as_miss = (res: typeof miss) => ({ status: res.status, error: res.error });

				// Each non-admin, the owner included, can read the cell but not its timeline.
				for (const [account, who] of [
					[owner, 'the owner'],
					[editor, 'an editor'],
					[viewer, 'a viewer'],
					[stranger, 'a stranger']
				] as const) {
					const h = account.create_session_headers();
					assert.ok(
						(await cross_rpc_call(t, rpc_path, 'cell_get', { id: cell_id }, h)).ok,
						`${who} could not read the cell`
					);
					const denied = await cross_rpc_call(t, rpc_path, 'cell_audit_find', { cell_id }, h);
					assert.ok(!denied.ok, `${who} read the audit timeline`);
					assert.deepStrictEqual(as_miss(denied), as_miss(miss), who);
				}

				// A deleted cell is the same 404 for the admin.
				expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_delete', { cell_id }, owner_h),
					CellDeleteOutput
				);
				const deleted = await cross_rpc_call(t, rpc_path, 'cell_audit_find', { cell_id }, admin_h);
				assert.ok(!deleted.ok, 'an admin read a deleted cell');
				assert.deepStrictEqual(as_miss(deleted), as_miss(miss), 'a deleted cell');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'audit_find pages by seq_before; out-of-range paging is invalid_params before the gate',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_audit_page_owner' });
				const stranger = await fixture.create_account({ username: 'cell_audit_page_stranger' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const stranger_h = stranger.create_session_headers();
				const admin_h = fixture.create_session_headers();

				const cell_id = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });
				for (let i = 0; i < 4; i++) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_update',
							{ cell_id, data: { label: `v${i}` } },
							owner_h
						),
						CellUpdateOutput
					);
				}

				const all = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_audit_find',
						{ cell_id, limit: CELL_AUDIT_FIND_LIMIT_MAX },
						admin_h
					),
					CellAuditFindOutput
				).events.map((e) => e.seq);
				assert.strictEqual(all.length, 5, 'the create and four updates');

				const walked: Array<number> = [];
				let seq_before: number | undefined;
				for (;;) {
					const page = expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_audit_find',
							seq_before === undefined ? { cell_id, limit: 2 } : { cell_id, seq_before, limit: 2 },
							admin_h
						),
						CellAuditFindOutput
					).events.map((e) => e.seq);
					assert.ok(page.length <= 2, 'page past its limit');
					if (page.length === 0) break;
					walked.push(...page);
					seq_before = page.at(-1);
				}
				assert.deepStrictEqual(walked, all, 'the walk skipped or repeated a row');

				const empty = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_audit_find', { cell_id, seq_before: 1 }, admin_h),
					CellAuditFindOutput
				);
				assert.deepStrictEqual(empty.events, []);

				const refused: Array<Record<string, unknown>> = [
					{ limit: 0 },
					{ limit: CELL_AUDIT_FIND_LIMIT_MAX + 1 },
					{ limit: 1.5 },
					{ limit: null },
					{ seq_before: 0 },
					{ seq_before: 1.5 },
					{ seq_before: Number.MAX_SAFE_INTEGER + 1 },
					{ seq_before: null },
					{ before: 1 },
					{ offset: 0 }
				];
				for (const extra of refused) {
					for (const h of [admin_h, owner_h, stranger_h]) {
						const res = await cross_rpc_call(
							t,
							rpc_path,
							'cell_audit_find',
							{ cell_id, ...extra },
							h
						);
						assert.ok(!res.ok, `cell_audit_find accepted ${JSON.stringify(extra)}`);
						assert.strictEqual(res.error?.code, JSONRPC_INVALID_PARAMS, JSON.stringify(extra));
						assert.strictEqual(error_reason(res), undefined, 'a paging refusal carries no reason');
					}
				}

				// In bounds, the owner and the stranger meet the 404 mask.
				for (const h of [owner_h, stranger_h]) {
					const masked = await cross_rpc_call(
						t,
						rpc_path,
						'cell_audit_find',
						{ cell_id, limit: 1 },
						h
					);
					assert.ok(!masked.ok, 'a non-admin read the audit timeline');
					assert.strictEqual(error_reason(masked), 'cell_not_found');
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'relation reads filter non-viewable targets: anon sees only public children',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_relvis_owner' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();

				// A public parent linking one public + one private child, as both
				// items and fields. The private child is owned by `owner`, so only
				// `owner` (and admin) can view it.
				const parent = await create_cell(t, rpc_path, owner_h, {
					kind: 'collection',
					data: {},
					visibility: 'public'
				});
				const pub_child = await create_cell(t, rpc_path, owner_h, {
					kind: 'note',
					data: {},
					visibility: 'public'
				});
				const priv_child = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });
				await wire_children(t, rpc_path, owner_h, parent, pub_child, priv_child);

				// Anonymous: only the public child surfaces in the bundle …
				const anon = fixture.fresh_transport({ origin: null });
				const bundle = expect_output(
					await cross_rpc_call(anon, rpc_path, 'cell_get', { id: parent }, {}),
					CellGetOutput
				);
				assert.deepStrictEqual(
					bundle.items.map((i) => i.item_id),
					[pub_child],
					'anon bundle leaked the private item'
				);
				assert.deepStrictEqual(
					bundle.fields.map((f) => f.target_id),
					[pub_child],
					'anon bundle leaked the private child field'
				);

				// … and in the forward paginating find verbs.
				const items = expect_output(
					await cross_rpc_call(anon, rpc_path, 'cell_item_find', { list_id: parent }, {}),
					CellItemFindOutput
				);
				assert.deepStrictEqual(
					items.rows.map((i) => i.item_id),
					[pub_child],
					'anon item list leaked the private item'
				);
				const fields = expect_output(
					await cross_rpc_call(anon, rpc_path, 'cell_field_find', { source_id: parent }, {}),
					CellFieldFindOutput
				);
				assert.deepStrictEqual(
					fields.rows.map((f) => f.target_id),
					[pub_child],
					'anon field_find leaked the private child'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'relation reads filter non-viewable targets: viewer-grant sees only independently-viewable children',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_relvis_grant_owner' });
				const viewer = await fixture.create_account({ username: 'cell_relvis_viewer' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const viewer_h = viewer.create_session_headers();

				// Private parent; one child the viewer will be granted, one they won't.
				const parent = await create_cell(t, rpc_path, owner_h, { kind: 'collection', data: {} });
				const shared_child = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });
				const priv_child = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });
				await wire_children(t, rpc_path, owner_h, parent, shared_child, priv_child);

				// Grant the viewer on parent AND shared_child — but not priv_child.
				for (const cell_id of [parent, shared_child]) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_grant_create',
							{ cell_id, level: 'viewer', principal: { kind: 'actor', actor_id: viewer.actor.id } },
							owner_h
						),
						CellGrantCreateOutput
					);
				}

				// The viewer can reach the parent, but its bundle exposes only the
				// child they can independently view.
				const bundle = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_get', { id: parent }, viewer_h),
					CellGetOutput
				);
				assert.deepStrictEqual(
					bundle.items.map((i) => i.item_id),
					[shared_child],
					'viewer bundle leaked the un-granted item'
				);
				assert.deepStrictEqual(
					bundle.fields.map((f) => f.target_id),
					[shared_child],
					'viewer bundle leaked the un-granted child field'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'item move reaches listed slots only: a hidden-item slot answers as an empty slot',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_slot_owner' });
				const editor = await fixture.create_account({ username: 'cell_slot_editor' });
				const insider = await fixture.create_account({ username: 'cell_slot_insider' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const editor_h = editor.create_session_headers();
				const insider_h = insider.create_session_headers();

				// `editor` and `insider` edit the parent; `insider` links its own
				// private child beside a public one, so only `insider` views both.
				const parent = await create_cell(t, rpc_path, owner_h, { kind: 'collection', data: {} });
				for (const grantee of [editor, insider]) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_grant_create',
							{
								cell_id: parent,
								level: 'editor',
								principal: { kind: 'actor', actor_id: grantee.actor.id }
							},
							owner_h
						),
						CellGrantCreateOutput
					);
				}
				const visible = await create_cell(t, rpc_path, owner_h, {
					kind: 'note',
					data: {},
					visibility: 'public'
				});
				const hidden = await create_cell(t, rpc_path, insider_h, { kind: 'note', data: {} });
				const pos_visible = fractional_index_between(null, null, { jitter: false });
				const pos_hidden = fractional_index_between(pos_visible, null, { jitter: false });
				const pos_empty = fractional_index_between(pos_hidden, null, { jitter: false });
				const pos_free = fractional_index_between(pos_empty, null, { jitter: false });
				for (const [item_id, position] of [
					[visible, pos_visible],
					[hidden, pos_hidden]
				] as const) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_item_insert',
							{ list_id: parent, item_id, position },
							insider_h
						),
						CellItemInsertOutput
					);
				}
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_field_set',
						{ source_id: parent, name: 'hidden_link', target_id: hidden },
						insider_h
					),
					CellFieldSetOutput
				);
				const move = (position: string, new_position: string, h: Record<string, string>) =>
					cross_rpc_call(
						t,
						rpc_path,
						'cell_item_move',
						{ list_id: parent, position, new_position },
						h
					);
				const slots = async (): Promise<Array<[string, string]>> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_item_find', { list_id: parent }, insider_h),
						CellItemFindOutput
					).rows.map((i) => [i.position, i.item_id]);

				// the hidden slot answers as the empty one, onto a free or a taken position
				const empty_free = await move(pos_empty, pos_free, editor_h);
				assert.ok(!empty_free.ok, 'an empty slot moved');
				assert.strictEqual(empty_free.status, 404);
				assert.deepStrictEqual(empty_free.error, {
					code: JSONRPC_ERROR_CODES.not_found,
					message: 'cell_item not found',
					data: { reason: 'cell_not_found' }
				});
				for (const [label, r] of Object.entries({
					hidden_free: await move(pos_hidden, pos_free, editor_h),
					empty_taken: await move(pos_empty, pos_visible, editor_h),
					hidden_taken: await move(pos_hidden, pos_visible, editor_h)
				})) {
					assert.strictEqual(r.status, empty_free.status, `${label}: status`);
					assert.deepStrictEqual(r.error, empty_free.error, `${label}: error`);
				}
				const before = [
					[pos_visible, visible],
					[pos_hidden, hidden]
				];
				assert.deepStrictEqual(await slots(), before, 'a refused move changed a slot');

				// accepted: a hidden occupant refuses position_taken
				const taken = await move(pos_visible, pos_hidden, editor_h);
				assert.ok(!taken.ok, 'a move onto a hidden occupant succeeded');
				assert.strictEqual(error_reason(taken), 'cell_item_position_taken');

				// a caller who views the child moves it
				const moved = expect_output(
					await move(pos_hidden, pos_free, insider_h),
					CellItemMoveOutput
				);
				assert.strictEqual(moved.item.item_id, hidden);
				expect_output(await move(pos_free, pos_hidden, insider_h), CellItemMoveOutput);

				// accepted: removing a hidden edge answers removed: true
				const field_del = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_field_remove',
						{ source_id: parent, name: 'hidden_link' },
						editor_h
					),
					CellFieldRemoveOutput
				);
				assert.strictEqual(field_del.removed, true);

				// a tombstoned child's slot answers as an empty slot, to its owner too
				expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_delete', { cell_id: hidden }, insider_h),
					CellDeleteOutput
				);
				for (const h of [insider_h, editor_h]) {
					for (const new_position of [pos_free, pos_visible]) {
						const r = await move(pos_hidden, new_position, h);
						assert.strictEqual(r.status, empty_free.status, 'tombstoned: status');
						assert.deepStrictEqual(r.error, empty_free.error, 'tombstoned: error');
					}
				}

				const item_del = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_remove',
						{ list_id: parent, position: pos_hidden },
						editor_h
					),
					CellItemRemoveOutput
				);
				assert.strictEqual(item_del.removed, true);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'cell_clone refuses more tokens than a request may hold',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_clone_tokens' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const ones = (count: number): Array<number> => Array.from({ length: count }, () => 1);
				const source = await create_cell(t, rpc_path, h, { data: { a: ones(9000) } });
				const clone = (params: Record<string, unknown>) =>
					cross_rpc_call(t, rpc_path, 'cell_clone', params, h);
				const refuse = async (params: Record<string, unknown>, label: string): Promise<void> => {
					const r = await clone(params);
					assert.strictEqual(r.status, 400, `${label}: ${JSON.stringify(r.error)}`);
					assert.strictEqual(error_reason(r), ERROR_CELL_CLONE_TOO_LARGE, label);
				};
				await refuse({ original_id: source, with_data_patch: { b: ones(9000) } }, 'far past');

				// an object, its two keys, two arrays, and their numbers
				const at_cap = MAX_JSON_TOKENS - 5 - 9000;
				await refuse({ original_id: source, with_data_patch: { b: ones(at_cap + 1) } }, 'one past');
				const { cell: full } = expect_output(
					await clone({ original_id: source, with_data_patch: { b: ones(at_cap) } }),
					CellCloneOutput
				);
				// a clone at the cap can itself be cloned, though not grown
				expect_output(await clone({ original_id: full.id }), CellCloneOutput);
				await refuse({ original_id: full.id, with_data_patch: { c: 1 } }, 'grown again');

				// each cell on its own: a root and an item past the cap only together
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_item_insert',
						{
							list_id: source,
							item_id: full.id,
							position: fractional_index_between(null, null, { jitter: false })
						},
						h
					),
					CellItemInsertOutput
				);
				expect_output(await clone({ original_id: source, deep: true }), CellCloneOutput);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'clone: shallow drops edges to non-viewable children (no count leak)',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_clone_vis_owner' });
				const cloner = await fixture.create_account({ username: 'cell_clone_vis_cloner' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const cloner_h = cloner.create_session_headers();
				// The keeper holds [keeper, admin], so its headers are the admin probe.
				const admin_h = fixture.create_session_headers();

				const parent = await create_cell(t, rpc_path, owner_h, {
					kind: 'collection',
					data: {},
					visibility: 'public'
				});
				const pub_child = await create_cell(t, rpc_path, owner_h, {
					kind: 'note',
					data: {},
					visibility: 'public'
				});
				const priv_child = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });
				await wire_children(t, rpc_path, owner_h, parent, pub_child, priv_child);

				// The cloner can read the public parent but not the private child.
				const clone = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_clone', { original_id: parent }, cloner_h),
					CellCloneOutput
				).cell;
				assert.strictEqual(clone.created_by, cloner.actor.id);

				// The ADMIN can view the private child, so an admin read of the clone
				// would surface the private edge if it had been copied — it must not.
				const admin_items = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_item_find', { list_id: clone.id }, admin_h),
					CellItemFindOutput
				);
				assert.deepStrictEqual(
					admin_items.rows.map((i) => i.item_id),
					[pub_child],
					'shallow clone copied the non-viewable item edge'
				);
				const admin_fields = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_field_find', { source_id: clone.id }, admin_h),
					CellFieldFindOutput
				);
				assert.deepStrictEqual(
					admin_fields.rows.map((f) => f.target_id),
					[pub_child],
					'shallow clone copied the non-viewable field edge'
				);

				// No skipped-child count surfaced in the clone's audit row — the
				// hidden child's existence must not leak to the cloner.
				const events = await find_audit_events(fixture, { event_type: 'cell_clone' }, rpc_path);
				const ev = events.find(
					(e) => (e.metadata as { new_id?: unknown } | null)?.new_id === clone.id
				);
				assert.ok(ev, 'no cell_clone audit row for the shallow clone');
				assert.strictEqual(
					(ev.metadata as { skipped_item_count?: number }).skipped_item_count,
					undefined,
					'shallow clone leaked the hidden-child count via skipped_item_count'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'clone: deep silently skips non-viewable children (no count leak)',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_clone_vis_deep_owner' });
				const cloner = await fixture.create_account({ username: 'cell_clone_vis_deep_cloner' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();
				const cloner_h = cloner.create_session_headers();
				const admin_h = fixture.create_session_headers();

				const parent = await create_cell(t, rpc_path, owner_h, {
					kind: 'collection',
					data: {},
					visibility: 'public'
				});
				const pub_child = await create_cell(t, rpc_path, owner_h, {
					kind: 'note',
					data: {},
					visibility: 'public'
				});
				const priv_child = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });
				await wire_children(t, rpc_path, owner_h, parent, pub_child, priv_child);

				const clone = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_clone',
						{ original_id: parent, deep: true },
						cloner_h
					),
					CellCloneOutput
				).cell;

				// Deep clone copies viewable children into fresh cells; the
				// non-viewable child is dropped. The admin (who can view everything)
				// reading the clone still sees exactly one item — proving the private
				// child was never cloned, not merely filtered from the cloner's view.
				const admin_items = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_item_find', { list_id: clone.id }, admin_h),
					CellItemFindOutput
				);
				assert.strictEqual(admin_items.rows.length, 1, 'deep clone cloned the non-viewable child');
				assert.notStrictEqual(
					admin_items.rows[0]!.item_id,
					pub_child,
					'deep clone reused the original child instead of cloning it'
				);

				const events = await find_audit_events(fixture, { event_type: 'cell_clone' }, rpc_path);
				const ev = events.find(
					(e) => (e.metadata as { new_id?: unknown } | null)?.new_id === clone.id
				);
				assert.ok(ev, 'no cell_clone audit row for the deep clone');
				const meta = ev.metadata as {
					deep?: boolean;
					item_count?: number;
					skipped_item_count?: number;
				};
				assert.strictEqual(meta.deep, true);
				assert.strictEqual(meta.item_count, 1, 'deep clone counted a non-viewable child');
				assert.strictEqual(
					meta.skipped_item_count,
					undefined,
					'deep clone leaked the hidden-child count via skipped_item_count'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'cell mutation audit metadata omits a null kind and path',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_audit_meta_owner' });
				const t = fixture.fresh_transport();
				const owner_h = owner.create_session_headers();

				const bare = await create_cell(t, rpc_path, owner_h, { data: {} });
				const kinded = await create_cell(t, rpc_path, owner_h, { kind: 'note', data: {} });
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id: bare, data: { label: 'v2' } },
						owner_h
					),
					CellUpdateOutput
				);

				const metadata_of = async (event_type: string, cell_id: string) => {
					const events = await find_audit_events(fixture, { event_type }, rpc_path);
					const ev = events.find(
						(e) => (e.metadata as { cell_id?: unknown } | null)?.cell_id === cell_id
					);
					assert.ok(ev, `no ${event_type} audit row for ${cell_id}`);
					return ev.metadata;
				};
				assert.deepStrictEqual(await metadata_of('cell_create', bare), { cell_id: bare });
				assert.deepStrictEqual(await metadata_of('cell_update', bare), { cell_id: bare });
				assert.deepStrictEqual(await metadata_of('cell_create', kinded), {
					cell_id: kinded,
					kind: 'note'
				});
			}
		);
	});
};
