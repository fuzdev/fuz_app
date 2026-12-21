import '../assert_dev_env.ts';

/**
 * Dedicated cell relation / ACL / audit parity suite for the cross-backend
 * harness — the sibling of `describe_cell_crud_cross_tests` covering every
 * cell verb beyond plain CRUD: `cell_grant_*`, `cell_field_*`,
 * `cell_member_*`, `cell_clone`, and `cell_audit_list`.
 *
 * Like the CRUD suite (and ws / sse), these verbs are live-mounted on the
 * spine RPC path but stay off the standard declared surface, so the generic
 * `describe_rpc_round_trip_tests` never drives them. Every success response
 * is parsed against the verb's declared **output** schema, so a TS↔Rust
 * envelope drift fails the suite — not just a payload-field drift.
 *
 * Coverage (gated on `capabilities.cell_relations`):
 *
 * - **grant lifecycle** — owner grants an actor-shaped editor; the grantee
 *   gains edit (was 404 before the grant); `cell_grant_list` is manage-tier
 *   (owner sees it, the editor gets the IDOR 404); revoke drops the edit path.
 * - **no owner principal** — a grant naming the cell's owner is refused
 *   `cell_grant_principal_is_owner`, with the owner's actor id sent lowercase
 *   or uppercase.
 * - **a live grantee** — a grant to a missing actor, and to one whose account
 *   the keeper deleted (a deleted owner's on the cell an admin now manages
 *   included), is one 404 `actor not found` with no data; a non-manager gets
 *   the same cell mask for a live actor and a missing one.
 * - **`cell_visibility_manage_only`** — the editor-grant holder can edit
 *   content but flipping `visibility` is 403 (the case the 5-verb CRUD cut
 *   couldn't reach without a grant principal).
 * - **fields** — `cell_field_set` UPSERT, forward + reverse `cell_field_list`,
 *   idempotent `cell_field_remove`.
 * - **relation-list caps** — past the default page of inbound edges, a
 *   reverse `cell_member_list` / `cell_field_list` with no `limit` answers the
 *   default page, an explicit `limit` caps it in either direction, and the
 *   forward list defaults the same — the same counts on both spines. A page is
 *   visible edges: a page's worth of private ends older than one public end
 *   still leaves the public one on an anonymous page, in all four lists. An
 *   out-of-range or mistyped `limit` (`0`, `-1`, `1.5`, past the max, `null`,
 *   a string) is `invalid_params` in every direction, and the reverse lists
 *   read oldest edge first. `cell_get`'s bundle counts the same way: hidden
 *   edges past its limit, ahead of one visible edge, leave that edge in an
 *   anonymous bundle with `*_truncated` false.
 * - **paging by cursor** — forward member positions page bytewise (`B Z Zz
 *   a a0`) with `member_pa` cursors, `with_cells` answering the one visible
 *   member cell at the reader's level and never the hidden one; the reverse list
 *   pages oldest first on a `member_ca` cursor, refused on the forward list;
 *   field names page bytewise (`a a_b aa b`, where a locale sorts `aa`
 *   ahead of `a_b`); `cell_grant_list` pages its grants on a `grant_ca`
 *   cursor.
 * - **members** — `cell_member_insert` at fractional-index positions (generated
 *   without jitter, so every run and both backends send one key sequence), forward
 *   (lex-ordered) + reverse `cell_member_list`, `cell_member_move`, idempotent
 *   `cell_member_remove`; an insert or a move onto a taken position →
 *   `invalid_params` `cell_member_position_taken`, leaving the rows as they were.
 * - **clone** — shallow copies member / field *edges* (shared `member_id` /
 *   `target_id`); deep clones each viewable member cell into a fresh cell at the
 *   same position. Both null `path` and stamp the caller as owner.
 * - **`shared_with: 'me'`** — the grant-footprint `cell_list` filter: a grantee
 *   lists exactly the cells that admit them via `cell_grant`, their own cells
 *   excluded, with the `cell_grants` enrichment keyed by cell id. Plus the two
 *   guards — null-auth is `cell_list_shared_with_requires_auth`, and any value
 *   other than `'me'` is `invalid_params` on both spines. The cross twin of
 *   the in-process `auth/cell_actions.list.db.test.ts` §"shared_with: me".
 * - **audit** — `cell_audit_list` is a global admin's alone: the admin reads
 *   the cell's timeline; the owner, an editor, a viewer and a stranger, each
 *   able to `cell_get` the public cell, get the 404 a missing id gets, as
 *   does the admin on a deleted cell. It pages: `seq_before` walks every row
 *   newest first with no gap or duplicate, `seq_before: 1` is an empty page,
 *   and an out-of-range `limit` or `seq_before`, a `null` for either, or an
 *   unknown key is `invalid_params` — the same for the owner and a stranger
 *   as for the admin, since the bounds are checked before the admin gate.
 * - **relation-read visibility** — listing edges toward a cell the caller
 *   can't view filters them out (no-existence-leak-via-edge): an anonymous
 *   viewer of a public list — and a viewer-grant holder of a private list —
 *   sees only independently-viewable member cells in the `cell_get` bundle and the
 *   forward `cell_member_list` / `cell_field_list`. The cross twin of the
 *   in-process `auth/cell_relation_visibility.db.test.ts`.
 * - **slot verbs over a hidden member cell** — `cell_member_move` reaches only
 *   the slots the forward list shows the caller: a slot holding a cell an
 *   editor can't view, or a tombstoned one, answers exactly as an empty slot
 *   (404 `cell_member`), onto a free or a taken position. Pinned as accepted:
 *   a hidden occupant still refuses `cell_member_position_taken`, and removing
 *   a hidden member or field edge answers `removed: true`.
 * - **clone bound** — a member cell past half the byte bound clones at one position
 *   and refuses at two (400 `cell_clone_too_large`), weighed per member; a
 *   cloner who can't view it clones the source without it; a patched clone's
 *   own patched clone refuses, so cloning can't grow a cell.
 * - **clone visibility** — a cloner who can view a public list but not a
 *   private member cell silently drops that member: an admin (who *can* view
 *   it) reading the clone still sees only the viewable edge, and the
 *   `cell_clone` audit row records no skipped-member count — so the source's
 *   hidden-member count can't leak to the cloner. The cross twin of
 *   `auth/cell_actions.clone.db.test.ts`.
 *
 * Only **actor-shaped** grants are exercised — role-shaped principals need a
 * closed role registry the Rust spine deliberately lacks, so role-grant
 * parity is out of scope here (the TS impl covers it in-process).
 *
 * @module
 */

import { describe, assert } from 'vitest';
import {
	fractional_index_between,
	fractional_indices_between
} from '@fuzdev/fuz_util/fractional_index.ts';

import {
	CELL_CLONE_DATA_BYTES_MAX,
	CELL_RELATIONS_BUNDLE_LIMIT,
	ERROR_CELL_CLONE_TOO_LARGE,
	CellCreateOutput,
	CellDeleteOutput,
	CellUpdateOutput,
	CellCloneOutput,
	CellGetOutput,
	CellListOutput
} from '../../auth/cell_action_specs.ts';
import {
	ERROR_CELL_GRANT_PRINCIPAL_IS_OWNER,
	CellGrantCreateOutput,
	CellGrantListOutput,
	CellGrantRevokeOutput
} from '../../auth/cell_grant_action_specs.ts';
import {
	CellFieldRemoveOutput,
	CellFieldListOutput,
	CellFieldSetOutput
} from '../../auth/cell_field_action_specs.ts';
import {
	CellMemberRemoveOutput,
	CellMemberInsertOutput,
	CellMemberListOutput,
	CellMemberMoveOutput
} from '../../auth/cell_member_action_specs.ts';
import {
	CELL_AUDIT_LIST_LIMIT_MAX,
	CellAuditListOutput
} from '../../auth/cell_audit_action_specs.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import { JSONRPC_INVALID_PARAMS } from '../../http/jsonrpc.ts';
import { JSONRPC_ERROR_CODES } from '../../http/jsonrpc_errors.ts';
import {
	CELL_RELATION_LIST_LIMIT_DEFAULT,
	CELL_RELATION_LIST_LIMIT_MAX
} from '../../auth/cell_relation_list_limit.ts';
import { list_audit_events } from './audit_cross_helpers.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call, error_reason, expect_output } from './cross_rpc.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';

/** Create a cell over the wire and return its id (the parity gate parses the output). */
const create_cell = async (
	t: FetchTransport,
	rpc_path: string,
	h: Record<string, string>,
	params: { kind?: string; data?: Record<string, unknown>; visibility?: string }
): Promise<string> =>
	expect_output(await cross_rpc_call(t, rpc_path, 'cell_create', params, h), CellCreateOutput).cell
		.id;

/**
 * Wire `pub_child` + `priv_child` under `parent` as both list members and
 * named fields, using the owner's headers (owner can edit parent + view both
 * children). The cross-process twin of the in-process `wire_children` in
 * `auth/cell_relation_visibility.db.test.ts`.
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
			'cell_member_insert',
			{ list_id: parent, member_id: pub_child, position: pos_a },
			owner_h
		),
		CellMemberInsertOutput
	);
	expect_output(
		await cross_rpc_call(
			t,
			rpc_path,
			'cell_member_insert',
			{ list_id: parent, member_id: priv_child, position: pos_b },
			owner_h
		),
		CellMemberInsertOutput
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
			'grant lifecycle: editor grant enables edit; grant_list is manage-tier; revoke drops it',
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

				// grant_list is manage-tier: owner sees the grant.
				const owner_grants = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_grant_list', { cell_id: cell.id }, owner_h),
					CellGrantListOutput
				);
				assert.ok(
					owner_grants.items.some((g) => g.id === grant.id),
					'owner grant_list omitted the grant'
				);

				// The editor (non-manage) gets the IDOR 404 on grant_list.
				const editor_grants = await cross_rpc_call(
					t,
					rpc_path,
					'cell_grant_list',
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
			requires(capabilities, ['cell_relations']),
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
			"cell_list shared_with: 'me' lists grant-admitted cells, excludes owned, enriches cell_grants",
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
				// The grant-admit control: owner-owned but NOT granted to the viewer.
				// Without it the semi-join is untested — the shared-with SQL's two
				// conjuncts (created_by IS DISTINCT FROM caller AND a grant admits)
				// would select the same set, so dropping the grant clause changes
				// nothing. This ungranted cell is exactly what dropping it would leak.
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
					await cross_rpc_call(t, rpc_path, 'cell_list', { shared_with: 'me' }, viewer_h),
					CellListOutput
				);
				assert.deepStrictEqual(
					listed.items.map((c) => c.id),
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
			'null-auth cell_list shared_with → cell_list_shared_with_requires_auth',
			async () => {
				const fixture = await setup_test();
				const anon = fixture.fresh_transport({ origin: null });
				const bad = await cross_rpc_call(anon, rpc_path, 'cell_list', { shared_with: 'me' }, {});
				assert.ok(!bad.ok, 'anon shared_with filter accepted');
				assert.strictEqual(error_reason(bad), 'cell_list_shared_with_requires_auth');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"cell_list shared_with other than 'me' → invalid_params",
			async () => {
				const fixture = await setup_test();
				// TS rejects at the schema (`literal('me')`), Rust in the handler
				// guard — both must land on -32602, so a caller can't widen the
				// grant footprint to another actor on either spine.
				const bad = await cross_rpc_call(
					fixture.fresh_transport(),
					rpc_path,
					'cell_list',
					{ shared_with: 'not-me' },
					fixture.create_session_headers()
				);
				assert.ok(!bad.ok, "cell_list accepted a shared_with other than 'me'");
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
			'field set → forward + reverse list → idempotent delete',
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
					await cross_rpc_call(t, rpc_path, 'cell_field_list', { source_id: source.id }, h),
					CellFieldListOutput
				);
				assert.ok(
					forward.items.some((f) => f.name === 'cover' && f.target_id === target.id),
					'forward field_list missing the field'
				);

				const reverse = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_field_list', { target_id: target.id }, h),
					CellFieldListOutput
				);
				assert.ok(
					reverse.items.some((f) => f.source_id === source.id),
					'reverse field_list missing the upfield'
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
			'relation lists default to a capped page and honor limit, forward and reverse',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_list_cap_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				// one past the default page, so an omitted limit shows the cap
				const inbound = CELL_RELATION_LIST_LIMIT_DEFAULT + 1;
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
							'cell_member_insert',
							{ list_id: parent, member_id: hub, position: positions[i] },
							h
						),
						CellMemberInsertOutput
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
						await cross_rpc_call(t, rpc_path, 'cell_member_list', params, h),
						CellMemberListOutput
					).items.length;
				const fields = async (params: Record<string, unknown>): Promise<number> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_field_list', params, h),
						CellFieldListOutput
					).items.length;
				for (const [label, count] of [
					['reverse members, no limit', await items({ member_id: hub })],
					['reverse fields, no limit', await fields({ target_id: hub })],
					['forward members, no limit', await items({ list_id: parent })],
					['forward fields, no limit', await fields({ source_id: source })]
				] as const) {
					assert.strictEqual(count, CELL_RELATION_LIST_LIMIT_DEFAULT, label);
				}
				assert.strictEqual(
					await items({ member_id: hub, limit: 3 }),
					3,
					'reverse members, limit 3'
				);
				assert.strictEqual(
					await fields({ target_id: hub, limit: 3 }),
					3,
					'reverse fields, limit 3'
				);
				assert.strictEqual(
					await items({ member_id: hub, limit: inbound }),
					inbound,
					'reverse members, limit past the default'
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
				const owner = await fixture.create_account({ username: 'cell_list_pad_owner' });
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
				// earlier) than one public edge, in all four lists.
				const target = await make('public');
				const child = await make('public');
				const source = await make('public');
				const parent = await make('public');
				const padding = CELL_RELATION_LIST_LIMIT_DEFAULT + 1;
				const positions = fractional_indices_between(null, null, padding + 1, { jitter: false });
				for (let i = 0; i <= padding; i++) {
					const end = await make(i < padding ? 'private' : 'public');
					const name = `link_${String(i).padStart(3, '0')}`;
					expect_output(
						await call('cell_field_set', { source_id: end, name: 'link', target_id: target }),
						CellFieldSetOutput
					);
					expect_output(
						await call('cell_member_insert', { list_id: end, member_id: child, position: 'a0' }),
						CellMemberInsertOutput
					);
					expect_output(
						await call('cell_field_set', { source_id: source, name, target_id: end }),
						CellFieldSetOutput
					);
					expect_output(
						await call('cell_member_insert', {
							list_id: parent,
							member_id: end,
							position: positions[i]
						}),
						CellMemberInsertOutput
					);
				}
				const anon_fields = async (params: Record<string, unknown>) =>
					expect_output(
						await cross_rpc_call(anon, rpc_path, 'cell_field_list', params, {}),
						CellFieldListOutput
					).items;
				const anon_items = async (params: Record<string, unknown>) =>
					expect_output(
						await cross_rpc_call(anon, rpc_path, 'cell_member_list', params, {}),
						CellMemberListOutput
					).items;
				assert.strictEqual(
					(await anon_fields({ target_id: target })).length,
					1,
					'reverse fields: the public source, past a page of private ones'
				);
				assert.strictEqual(
					(await anon_items({ member_id: child })).length,
					1,
					'reverse members: the public list, past a page of private ones'
				);
				assert.strictEqual(
					(await anon_fields({ source_id: source })).length,
					1,
					'forward fields: the public target, past a page of private ones'
				);
				assert.strictEqual(
					(await anon_items({ list_id: parent })).length,
					1,
					'forward members: the public member, past a page of private ones'
				);
				// the owner views every end: a full default page
				const owned = expect_output(
					await call('cell_field_list', { target_id: target }),
					CellFieldListOutput
				).items;
				assert.strictEqual(owned.length, CELL_RELATION_LIST_LIMIT_DEFAULT, "the owner's page");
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
							'cell_member_insert',
							{ list_id: parent, member_id: end, position: key },
							h
						),
						CellMemberInsertOutput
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
					seen.members.map((i) => i.member_id),
					[shown],
					'the visible member, past the hidden ones'
				);
				assert.deepStrictEqual(
					seen.fields.map((f) => f.target_id),
					[shown],
					'the visible field, past the hidden ones'
				);
				assert.strictEqual(seen.members_truncated, false, 'hidden members do not count');
				assert.strictEqual(seen.fields_truncated, false, 'hidden fields do not count');
				// the owner views every far end: past the limit, so truncated
				const owned = await get(t, h);
				assert.strictEqual(owned.members.length, CELL_RELATIONS_BUNDLE_LIMIT);
				assert.strictEqual(owned.fields.length, CELL_RELATIONS_BUNDLE_LIMIT);
				assert.strictEqual(owned.members_truncated, true);
				assert.strictEqual(owned.fields_truncated, true);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'relation lists and grants page by cursor: bytewise keys, edges oldest first, each far end once',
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
						await call('cell_member_insert', { list_id: parent, member_id: child, position }),
						CellMemberInsertOutput
					);
				}
				expect_output(
					await call('cell_member_insert', { list_id: parent, member_id: hidden, position: '0a' }),
					CellMemberInsertOutput
				);
				const positions: Array<string> = [];
				const cursors: Array<string> = [];
				let cursor: string | null = null;
				do {
					const page: CellMemberListOutput = expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_member_list',
							{ list_id: parent, limit: 2, cursor, with_cells: true },
							rh
						),
						CellMemberListOutput
					);
					positions.push(...page.items.map((i) => i.position));
					// the hidden child is no member and no cell; the shown one once
					assert.deepStrictEqual(
						page.cells?.map((c) => c.id),
						[child]
					);
					assert.strictEqual(page.cells?.[0]?.grant_count, null, 'below manage');
					cursor = page.next_cursor;
					if (cursor !== null) cursors.push(cursor);
				} while (cursor !== null);
				assert.deepStrictEqual(positions, ['B', 'Z', 'Zz', 'a', 'a0']);
				assert.deepStrictEqual(cursors, ['v1.member_pa.Z', 'v1.member_pa.a']);
				// reverse: oldest first, a cursor carrying the edge
				const other = await make('public');
				expect_output(
					await call('cell_member_insert', { list_id: other, member_id: child, position: 'm' }),
					CellMemberInsertOutput
				);
				const first = expect_output(
					await call('cell_member_list', { member_id: child, limit: 5 }),
					CellMemberListOutput
				);
				assert.ok(first.next_cursor?.startsWith('v1.member_ca.'), String(first.next_cursor));
				assert.deepStrictEqual(
					first.items.map((i) => i.list_id),
					Array(5).fill(parent)
				);
				const rest = expect_output(
					await call('cell_member_list', { member_id: child, limit: 5, cursor: first.next_cursor }),
					CellMemberListOutput
				);
				assert.deepStrictEqual(
					rest.items.map((i) => [i.list_id, i.position]),
					[[other, 'm']]
				);
				assert.strictEqual(rest.next_cursor, null);
				const crossed = await call('cell_member_list', {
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
					const page: CellFieldListOutput = expect_output(
						await call('cell_field_list', { source_id: parent, limit: 3, cursor }),
						CellFieldListOutput
					);
					names.push(...page.items.map((f) => f.name));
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
					await call('cell_grant_list', { cell_id: hidden, limit: 2 }),
					CellGrantListOutput
				);
				assert.strictEqual(grants_first.items.length, 2);
				assert.ok(grants_first.next_cursor?.startsWith('v1.grant_ca.'));
				const grants_rest = expect_output(
					await call('cell_grant_list', {
						cell_id: hidden,
						limit: 2,
						cursor: grants_first.next_cursor
					}),
					CellGrantListOutput
				);
				assert.strictEqual(grants_rest.items.length, 1);
				assert.strictEqual(grants_rest.next_cursor, null);
				assert.strictEqual(
					new Set([...grants_first.items, ...grants_rest.items].map((g) => g.id)).size,
					3
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'relation-list limit: out-of-range and mistyped values refused alike, forward and reverse',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_list_limit_owner' });
				const t = fixture.fresh_transport();
				const h = owner.create_session_headers();
				const cell = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, h),
					CellCreateOutput
				).cell.id;
				const directions: Array<readonly [string, Record<string, unknown>]> = [
					['cell_field_list', { source_id: cell }],
					['cell_field_list', { target_id: cell }],
					['cell_member_list', { list_id: cell }],
					['cell_member_list', { member_id: cell }]
				];
				for (const [method, base] of directions) {
					for (const limit of [0, -1, 1.5, CELL_RELATION_LIST_LIMIT_MAX + 1, null, '5']) {
						const res = await cross_rpc_call(t, rpc_path, method, { ...base, limit }, h);
						const label = `${method} ${JSON.stringify(base)} limit ${JSON.stringify(limit)}`;
						assert.ok(!res.ok, `${label} must be refused`);
						assert.strictEqual(res.error?.code, JSONRPC_INVALID_PARAMS, label);
						assert.strictEqual(error_reason(res), undefined, label);
					}
					for (const limit of [1, CELL_RELATION_LIST_LIMIT_MAX]) {
						const res = await cross_rpc_call(t, rpc_path, method, { ...base, limit }, h);
						assert.ok(res.ok, `${method} ${JSON.stringify(base)} limit ${limit}`);
					}
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'reverse relation lists read oldest edge first, so a page of one is the oldest',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_list_order_owner' });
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
							'cell_member_insert',
							{ list_id: end, member_id: hub, position: 'a0' },
							h
						),
						CellMemberInsertOutput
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
						await cross_rpc_call(t, rpc_path, 'cell_member_list', { member_id: hub, limit }, h),
						CellMemberListOutput
					).items.map((i) => i.list_id);
				const sources = async (limit?: number) =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_field_list', { target_id: hub, limit }, h),
						CellFieldListOutput
					).items.map((f) => f.source_id);
				assert.deepStrictEqual(await parents(), ends, 'reverse members, oldest first');
				assert.deepStrictEqual(await parents(1), [ends[0]], 'reverse members, a page of one');
				assert.deepStrictEqual(await sources(), ends, 'reverse fields, oldest first');
				assert.deepStrictEqual(await sources(1), [ends[0]], 'reverse fields, a page of one');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'member insert → ordered forward + reverse list → move → idempotent remove',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_member_owner' });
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
						'cell_member_insert',
						{ list_id: parent, member_id: child_a, position: pos_a },
						h
					),
					CellMemberInsertOutput
				);
				assert.strictEqual(ins_a.member.member_id, child_a);

				const pos_b = fractional_index_between(pos_a, null, { jitter: false });
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_member_insert',
						{ list_id: parent, member_id: child_b, position: pos_b },
						h
					),
					CellMemberInsertOutput
				);

				// Forward list is lex-ordered by position; child_a (pos_a < pos_b) first.
				const forward = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_member_list', { list_id: parent }, h),
					CellMemberListOutput
				);
				assert.strictEqual(forward.items.length, 2);
				assert.strictEqual(forward.items[0]!.member_id, child_a);
				assert.strictEqual(forward.items[1]!.member_id, child_b);

				// Reverse list — which parents contain child_a.
				const reverse = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_member_list', { member_id: child_a }, h),
					CellMemberListOutput
				);
				assert.ok(
					reverse.items.some((i) => i.list_id === parent),
					'reverse member list missing the list'
				);

				// Move child_b ahead of child_a.
				const new_pos = fractional_index_between(null, pos_a, { jitter: false });
				const moved = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_member_move',
						{ list_id: parent, position: pos_b, new_position: new_pos },
						h
					),
					CellMemberMoveOutput
				);
				assert.strictEqual(moved.member.position, new_pos);
				assert.strictEqual(moved.member.member_id, child_b);

				// Idempotent delete on the slot key.
				const del = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_member_remove',
						{ list_id: parent, position: pos_a },
						h
					),
					CellMemberRemoveOutput
				);
				assert.strictEqual(del.removed, true);
				const del2 = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_member_remove',
						{ list_id: parent, position: pos_a },
						h
					),
					CellMemberRemoveOutput
				);
				assert.strictEqual(del2.removed, false);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'a taken member position → invalid_params cell_member_position_taken, on insert and on move',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'cell_member_taken' });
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
				for (const [member_id, position] of [
					[child_a, pos_a],
					[child_b, pos_b]
				] as const) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_member_insert',
							{ list_id: parent, member_id, position },
							h
						),
						CellMemberInsertOutput
					);
				}
				const refusals = {
					insert: await cross_rpc_call(
						t,
						rpc_path,
						'cell_member_insert',
						{ list_id: parent, member_id: child_c, position: pos_a },
						h
					),
					move: await cross_rpc_call(
						t,
						rpc_path,
						'cell_member_move',
						{ list_id: parent, position: pos_b, new_position: pos_a },
						h
					)
				};
				for (const [label, refused] of Object.entries(refusals)) {
					assert.ok(!refused.ok, `${label} onto a taken position succeeded`);
					assert.strictEqual(refused.error?.code, JSONRPC_INVALID_PARAMS, `${label}: code`);
					assert.strictEqual(
						error_reason(refused),
						'cell_member_position_taken',
						`${label}: reason`
					);
				}
				// neither refusal added or moved a row
				const items = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_member_list', { list_id: parent }, h),
					CellMemberListOutput
				).items;
				assert.deepStrictEqual(
					items.map((item) => [item.position, item.member_id]),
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
						'cell_member_insert',
						{ list_id: source, member_id: child, position: child_pos },
						h
					),
					CellMemberInsertOutput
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

				// Shallow clone: new owned cell, path nulled, member edge shares the
				// same member_id, field edge shares the same target_id.
				const shallow = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_clone', { source_id: source }, h),
					CellCloneOutput
				).cell;
				assert.notStrictEqual(shallow.id, source);
				assert.strictEqual(shallow.created_by, owner.actor.id);
				assert.strictEqual(shallow.path, null);

				const shallow_items = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_member_list', { list_id: shallow.id }, h),
					CellMemberListOutput
				);
				assert.strictEqual(shallow_items.items.length, 1);
				assert.strictEqual(
					shallow_items.items[0]!.member_id,
					child,
					'shallow clone re-pointed the child'
				);

				const shallow_fields = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_field_list', { source_id: shallow.id }, h),
					CellFieldListOutput
				);
				assert.strictEqual(shallow_fields.items.length, 1);
				assert.strictEqual(shallow_fields.items[0]!.target_id, field_target);

				// Deep clone: the child edge points at a NEW cloned cell, not the
				// original child; the field edge still shares the target.
				const deep = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_clone', { source_id: source, deep: true }, h),
					CellCloneOutput
				).cell;
				const deep_items = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_member_list', { list_id: deep.id }, h),
					CellMemberListOutput
				);
				assert.strictEqual(deep_items.items.length, 1);
				assert.notStrictEqual(
					deep_items.items[0]!.member_id,
					child,
					'deep clone reused the original child'
				);
				const deep_fields = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_field_list', { source_id: deep.id }, h),
					CellFieldListOutput
				);
				assert.strictEqual(deep_fields.items.length, 1);
				assert.strictEqual(deep_fields.items[0]!.target_id, field_target);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'clone: refuses past the byte bound, weighing the patched root and each viewable member',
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
							'cell_member_insert',
							{ list_id: source, member_id: heavy, position },
							owner_h
						),
						CellMemberInsertOutput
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
						{ source_id: source, deep, ...(with_data_patch && { with_data_patch }) },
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

				const patched = (source_id: string, key: string) =>
					cross_rpc_call(
						t,
						rpc_path,
						'cell_clone',
						{ source_id, with_data_patch: { [key]: parts } },
						owner_h
					);
				const grown = expect_output(await patched(source, 'one'), CellCloneOutput).cell;
				assert_refused(await patched(grown.id, 'two'));
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'audit_list is admin-only: an admin reads the timeline; owner, editor, viewer and stranger get the 404 a missing id gets',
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
					await cross_rpc_call(t, rpc_path, 'cell_audit_list', { cell_id }, admin_h),
					CellAuditListOutput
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
					'cell_audit_list',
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
					const denied = await cross_rpc_call(t, rpc_path, 'cell_audit_list', { cell_id }, h);
					assert.ok(!denied.ok, `${who} read the audit timeline`);
					assert.deepStrictEqual(as_miss(denied), as_miss(miss), who);
				}

				// A deleted cell is the same 404 for the admin.
				expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_delete', { cell_id }, owner_h),
					CellDeleteOutput
				);
				const deleted = await cross_rpc_call(t, rpc_path, 'cell_audit_list', { cell_id }, admin_h);
				assert.ok(!deleted.ok, 'an admin read a deleted cell');
				assert.deepStrictEqual(as_miss(deleted), as_miss(miss), 'a deleted cell');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'audit_list pages by seq_before; out-of-range paging is invalid_params before the gate',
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
						'cell_audit_list',
						{ cell_id, limit: CELL_AUDIT_LIST_LIMIT_MAX },
						admin_h
					),
					CellAuditListOutput
				).events.map((e) => e.seq);
				assert.strictEqual(all.length, 5, 'the create and four updates');

				const walked: Array<number> = [];
				let seq_before: number | undefined;
				for (;;) {
					const page = expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_audit_list',
							seq_before === undefined ? { cell_id, limit: 2 } : { cell_id, seq_before, limit: 2 },
							admin_h
						),
						CellAuditListOutput
					).events.map((e) => e.seq);
					assert.ok(page.length <= 2, 'page past its limit');
					if (page.length === 0) break;
					walked.push(...page);
					seq_before = page.at(-1);
				}
				assert.deepStrictEqual(walked, all, 'the walk skipped or repeated a row');

				const empty = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_audit_list', { cell_id, seq_before: 1 }, admin_h),
					CellAuditListOutput
				);
				assert.deepStrictEqual(empty.events, []);

				const refused: Array<Record<string, unknown>> = [
					{ limit: 0 },
					{ limit: CELL_AUDIT_LIST_LIMIT_MAX + 1 },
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
							'cell_audit_list',
							{ cell_id, ...extra },
							h
						);
						assert.ok(!res.ok, `cell_audit_list accepted ${JSON.stringify(extra)}`);
						assert.strictEqual(res.error?.code, JSONRPC_INVALID_PARAMS, JSON.stringify(extra));
						assert.strictEqual(error_reason(res), undefined, 'a paging refusal carries no reason');
					}
				}

				// In bounds, the owner and the stranger meet the 404 mask.
				for (const h of [owner_h, stranger_h]) {
					const masked = await cross_rpc_call(
						t,
						rpc_path,
						'cell_audit_list',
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
				// members and fields. The private child is owned by `owner`, so only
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
					bundle.members.map((i) => i.member_id),
					[pub_child],
					'anon bundle leaked the private member'
				);
				assert.deepStrictEqual(
					bundle.fields.map((f) => f.target_id),
					[pub_child],
					'anon bundle leaked the private child field'
				);

				// … and in the forward paginating list verbs.
				const items = expect_output(
					await cross_rpc_call(anon, rpc_path, 'cell_member_list', { list_id: parent }, {}),
					CellMemberListOutput
				);
				assert.deepStrictEqual(
					items.items.map((i) => i.member_id),
					[pub_child],
					'anon member list leaked the private member'
				);
				const fields = expect_output(
					await cross_rpc_call(anon, rpc_path, 'cell_field_list', { source_id: parent }, {}),
					CellFieldListOutput
				);
				assert.deepStrictEqual(
					fields.items.map((f) => f.target_id),
					[pub_child],
					'anon field_list leaked the private child'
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
					bundle.members.map((i) => i.member_id),
					[shared_child],
					'viewer bundle leaked the un-granted member'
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
			'member move reaches listed slots only: a hidden-member slot answers as an empty slot',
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
				for (const [member_id, position] of [
					[visible, pos_visible],
					[hidden, pos_hidden]
				] as const) {
					expect_output(
						await cross_rpc_call(
							t,
							rpc_path,
							'cell_member_insert',
							{ list_id: parent, member_id, position },
							insider_h
						),
						CellMemberInsertOutput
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
						'cell_member_move',
						{ list_id: parent, position, new_position },
						h
					);
				const slots = async (): Promise<Array<[string, string]>> =>
					expect_output(
						await cross_rpc_call(t, rpc_path, 'cell_member_list', { list_id: parent }, insider_h),
						CellMemberListOutput
					).items.map((i) => [i.position, i.member_id]);

				// the hidden slot answers as the empty one, onto a free or a taken position
				const empty_free = await move(pos_empty, pos_free, editor_h);
				assert.ok(!empty_free.ok, 'an empty slot moved');
				assert.strictEqual(empty_free.status, 404);
				assert.deepStrictEqual(empty_free.error, {
					code: JSONRPC_ERROR_CODES.not_found,
					message: 'cell_member not found',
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
				assert.strictEqual(error_reason(taken), 'cell_member_position_taken');

				// a caller who views the child moves it
				const moved = expect_output(
					await move(pos_hidden, pos_free, insider_h),
					CellMemberMoveOutput
				);
				assert.strictEqual(moved.member.member_id, hidden);
				expect_output(await move(pos_free, pos_hidden, insider_h), CellMemberMoveOutput);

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
						'cell_member_remove',
						{ list_id: parent, position: pos_hidden },
						editor_h
					),
					CellMemberRemoveOutput
				);
				assert.strictEqual(item_del.removed, true);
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
					await cross_rpc_call(t, rpc_path, 'cell_clone', { source_id: parent }, cloner_h),
					CellCloneOutput
				).cell;
				assert.strictEqual(clone.created_by, cloner.actor.id);

				// The ADMIN can view the private child, so an admin read of the clone
				// would surface the private edge if it had been copied — it must not.
				const admin_items = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_member_list', { list_id: clone.id }, admin_h),
					CellMemberListOutput
				);
				assert.deepStrictEqual(
					admin_items.items.map((i) => i.member_id),
					[pub_child],
					'shallow clone copied the non-viewable member edge'
				);
				const admin_fields = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_field_list', { source_id: clone.id }, admin_h),
					CellFieldListOutput
				);
				assert.deepStrictEqual(
					admin_fields.items.map((f) => f.target_id),
					[pub_child],
					'shallow clone copied the non-viewable field edge'
				);

				// No skipped-child count surfaced in the clone's audit row — the
				// hidden child's existence must not leak to the cloner. (`_testing_reset`
				// wiped audit_log at setup, so this is the only cell_clone event.)
				const events = await list_audit_events(fixture, { event_type: 'cell_clone' }, rpc_path);
				const ev = events.find(
					(e) => (e.metadata as { new_id?: unknown } | null)?.new_id === clone.id
				);
				assert.ok(ev, 'no cell_clone audit row for the shallow clone');
				assert.strictEqual(
					(ev.metadata as { skipped_member_count?: number }).skipped_member_count,
					undefined,
					'shallow clone leaked the hidden-child count via skipped_member_count'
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
						{ source_id: parent, deep: true },
						cloner_h
					),
					CellCloneOutput
				).cell;

				// Deep clone copies viewable children into fresh cells; the
				// non-viewable child is dropped. The admin (who can view everything)
				// reading the clone still sees exactly one member — proving the private
				// child was never cloned, not merely filtered from the cloner's view.
				const admin_items = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_member_list', { list_id: clone.id }, admin_h),
					CellMemberListOutput
				);
				assert.strictEqual(admin_items.items.length, 1, 'deep clone cloned the non-viewable child');
				assert.notStrictEqual(
					admin_items.items[0]!.member_id,
					pub_child,
					'deep clone reused the original child instead of cloning it'
				);

				const events = await list_audit_events(fixture, { event_type: 'cell_clone' }, rpc_path);
				const ev = events.find(
					(e) => (e.metadata as { new_id?: unknown } | null)?.new_id === clone.id
				);
				assert.ok(ev, 'no cell_clone audit row for the deep clone');
				const meta = ev.metadata as {
					deep?: boolean;
					member_count?: number;
					skipped_member_count?: number;
				};
				assert.strictEqual(meta.deep, true);
				assert.strictEqual(meta.member_count, 1, 'deep clone counted a non-viewable child');
				assert.strictEqual(
					meta.skipped_member_count,
					undefined,
					'deep clone leaked the hidden-child count via skipped_member_count'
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
					const events = await list_audit_events(fixture, { event_type }, rpc_path);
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
