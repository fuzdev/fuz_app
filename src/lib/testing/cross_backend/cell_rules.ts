import '../assert_dev_env.ts';

/**
 * Cross-backend suite for the **verb-level cell rules**: what the access rules
 * of fuz_app's `docs/security.md` §Authorization say a caller gets back from
 * the public verbs, held over the wire on every spine. The cases are listed on
 * `describe_cell_rules_cross_tests`.
 *
 * Each case states one rule and holds no more of it than the other cell
 * suites leave unheld: `cell_crud` reads a deleted cell back only through
 * `cell_get`, `cell_relations` leaves out a cell the caller owns that grants
 * it nothing.
 *
 * @module
 */

import { describe, assert } from 'vitest';
import { fractional_index_between } from '@fuzdev/fuz_util/fractional_index.ts';

import {
	CELL_LIST_LIMIT_MAX,
	CellCreateOutput,
	CellDeleteOutput,
	CellGetOutput,
	CellListOutput,
	CellUpdateOutput,
	ERROR_CELL_NOT_FOUND
} from '../../auth/cell_action_specs.ts';
import { type CellJson } from '../../auth/cell_json_schema.ts';
import {
	CellGrantCreateOutput,
	CellGrantRevokeOutput,
	ERROR_CELL_GRANT_NOT_FOUND
} from '../../auth/cell_grant_action_specs.ts';
import { CellFieldListOutput, CellFieldSetOutput } from '../../auth/cell_field_action_specs.ts';
import {
	CellMemberInsertOutput,
	CellMemberListOutput
} from '../../auth/cell_member_action_specs.ts';
import { ROLE_ADMIN } from '../../auth/role_schema.ts';
import { requires, test_if } from './capabilities.ts';
import { CELL_EDITOR_ROLE, CELL_ROLE_HOLDER_USERNAME } from './cell_grant_role.ts';
import { cross_rpc_call, error_reason, expect_output, type RpcResult } from './cross_rpc.ts';
import { cross_account_purge } from './revocation_drivers.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';

/** Options for `describe_cell_rules_cross_tests`. */
export interface CellRulesCrossTestOptions extends RpcPathCapabilityGatedCrossSuiteOptions {
	/**
	 * The role the owner-guard case grants, which the `CELL_ROLE_HOLDER_USERNAME`
	 * account the setup seeds must hold and the backend's cell role registry
	 * must know — `cell_grant_role`'s role, and its default `CELL_EDITOR_ROLE`.
	 * It must not be `ROLE_ADMIN` (an admin reaches every cell; `cell_grant_role`
	 * refuses it too, and both suites share the role): the call throws.
	 * `ROLE_KEEPER` serves a backend
	 * with only the builtin roles.
	 */
	readonly role?: string;
}

/**
 * Cross-backend parity for the verb-level cell rules:
 *
 * - **no listing form returns a deleted cell**, whatever grants it kept — to
 *   its owner, a `viewer` grantee and a global admin (granted too), a private
 *   cell deleted with its grants and its edges left in place is gone from
 *   `cell_list` (general and by `ids`), `shared_with: 'me'` (the grantee and
 *   the admin), `cell_field_list` and `cell_member_list` in both directions,
 *   and `cell_get` (404 `cell_not_found`); a live twin with the same grants
 *   and edges stays in every list, and both were listed before the delete.
 * - **`shared_with: 'me'` leaves out a cell the caller owns** — an owner can't
 *   grant itself, so the role holder grants its own role on a cell it owns;
 *   that cell stays out of its `shared_with` list while another owner's cell
 *   carrying the same grant is in it, and its general list has both.
 * - **a system cell is edited by a global admin alone** — an owner grants an
 *   `editor` grant, which edits, then the owner's account is purged
 *   (`account_purge`), leaving the cell's `created_by` null; the grantee still
 *   reads it (`can_edit: false`), its edit is refused 404 `cell_not_found` as
 *   any edit it can't make is, and a global admin's edit succeeds.
 * - **a grantee revokes its own grant and no other's** — of an `editor` and a
 *   `viewer` grantee of one private cell, each revoking the other's grant is
 *   refused 404 `cell_grant_not_found` and both still read the cell; the
 *   editor's revoke of its own answers `still_admitted: false` and it reads
 *   the cell no more, while on a public cell a self-revoke answers `true`.
 * - **a root's owner doesn't read another's contribution under it** — a
 *   private contribution under a public root, by another account, answers the
 *   root's owner 404 `cell_not_found` until a grant admits it.
 *
 * The owner-guard case seeds `CELL_ROLE_HOLDER_USERNAME` holding `role`, as
 * `describe_cell_grant_role_cross_tests` does; `describe_spine_cross_suites`
 * passes both suites `suite_roles.cell_grant`. Gated on
 * `capabilities.cell_relations` (the deleted-cell case also `cell_crud`, the
 * system-cell case also `account_lifecycle`).
 *
 * `cell_clone`'s child load (`query_cell_load_many_within`) is not a listing
 * form here: the member list filters its ids first, so its deleted-cell clause
 * is held in-process only.
 */
export const describe_cell_rules_cross_tests = (options: CellRulesCrossTestOptions): void => {
	const { setup_test, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const role = options.role ?? CELL_EDITOR_ROLE;
	if (role === ROLE_ADMIN) {
		throw new Error(
			'describe_cell_rules_cross_tests: `role` must not be admin — an admin reaches every ' +
				'cell, and cell_grant_role, which shares the role, refuses it'
		);
	}

	type Fixture = Awaited<ReturnType<typeof setup_test>>;
	type Account = Awaited<ReturnType<Fixture['create_account']>>;
	type Headers = Record<string, string>;

	const call = (
		fixture: Fixture,
		method: string,
		params: Record<string, unknown>,
		h: Headers
	): Promise<RpcResult> => cross_rpc_call(fixture.transport, rpc_path, method, params, h);

	const create = async (
		fixture: Fixture,
		h: Headers,
		params: Record<string, unknown>
	): Promise<CellJson> =>
		expect_output(await call(fixture, 'cell_create', { data: {}, ...params }, h), CellCreateOutput)
			.cell;

	const grant_actor = async (
		fixture: Fixture,
		h: Headers,
		cell_id: string,
		actor_id: string,
		level: 'viewer' | 'editor'
	): Promise<void> => {
		expect_output(
			await call(
				fixture,
				'cell_grant_create',
				{ cell_id, level, principal: { kind: 'actor', actor_id } },
				h
			),
			CellGrantCreateOutput
		);
	};

	const grant_role = async (fixture: Fixture, h: Headers, cell_id: string): Promise<void> => {
		expect_output(
			await call(
				fixture,
				'cell_grant_create',
				{ cell_id, level: 'viewer', principal: { kind: 'role', role } },
				h
			),
			CellGrantCreateOutput
		);
	};

	/**
	 * The ids of the cells `cell_list` answers `h` with `params`: a page of the
	 * cap, or an `ids` batch, which is never paged and takes no `limit`.
	 */
	const list_ids = async (
		fixture: Fixture,
		h: Headers,
		params: Record<string, unknown>
	): Promise<Array<string>> =>
		expect_output(
			await call(
				fixture,
				'cell_list',
				'ids' in params ? params : { limit: CELL_LIST_LIMIT_MAX, ...params },
				h
			),
			CellListOutput
		).items.map((c) => c.id);

	/** The far ends of the fields `cell_field_list` answers `h` with `params`. */
	const field_ends = async (
		fixture: Fixture,
		h: Headers,
		params: { source_id: string } | { target_id: string }
	): Promise<Array<string>> =>
		expect_output(await call(fixture, 'cell_field_list', params, h), CellFieldListOutput).items.map(
			(f) => ('source_id' in params ? f.target_id : f.source_id)
		);

	/** The far ends of the members `cell_member_list` answers `h` with `params`. */
	const item_ends = async (
		fixture: Fixture,
		h: Headers,
		params: { list_id: string } | { member_id: string }
	): Promise<Array<string>> =>
		expect_output(
			await call(fixture, 'cell_member_list', params, h),
			CellMemberListOutput
		).items.map((i) => ('list_id' in params ? i.member_id : i.list_id));

	describe('cell rules (parity)', () => {
		test_if(
			requires(capabilities, ['cell_crud', 'cell_relations']),
			'no listing form returns a deleted cell, whatever grants it kept: owner, grantee, admin',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'rules_tomb_owner' });
				const grantee = await fixture.create_account({ username: 'rules_tomb_grantee' });
				const owner_h = owner.create_session_headers();
				const admin_h = fixture.create_session_headers();

				// a public parent and a public far end, so every caller lists their
				// edges; the private deleted cell and its live twin sit between them
				const parent = await create(fixture, owner_h, { kind: 'note', visibility: 'public' });
				const far = await create(fixture, owner_h, { kind: 'note', visibility: 'public' });
				const doomed = await create(fixture, owner_h, { kind: 'note' });
				const live = await create(fixture, owner_h, { kind: 'note' });

				const first = fractional_index_between(null, null, { jitter: false });
				const second = fractional_index_between(first, null, { jitter: false });
				for (const [cell, name, position] of [
					[doomed, 'doomed', first],
					[live, 'live', second]
				] as const) {
					// grants the delete leaves in place, the admin's too, so its
					// `shared_with` list has a row to keep or drop
					await grant_actor(fixture, owner_h, cell.id, grantee.actor.id, 'viewer');
					await grant_actor(fixture, owner_h, cell.id, fixture.actor.id, 'viewer');
					// edges with the cell at each end
					expect_output(
						await call(
							fixture,
							'cell_field_set',
							{ source_id: parent.id, name, target_id: cell.id },
							owner_h
						),
						CellFieldSetOutput
					);
					expect_output(
						await call(
							fixture,
							'cell_field_set',
							{ source_id: cell.id, name: 'far', target_id: far.id },
							owner_h
						),
						CellFieldSetOutput
					);
					expect_output(
						await call(
							fixture,
							'cell_member_insert',
							{ list_id: parent.id, member_id: cell.id, position },
							owner_h
						),
						CellMemberInsertOutput
					);
					expect_output(
						await call(
							fixture,
							'cell_member_insert',
							{ list_id: cell.id, member_id: far.id, position: first },
							owner_h
						),
						CellMemberInsertOutput
					);
				}

				const callers: ReadonlyArray<{ label: string; h: Headers; shared: boolean }> = [
					{ label: 'owner', h: owner_h, shared: false },
					{ label: 'grantee', h: grantee.create_session_headers(), shared: true },
					{ label: 'admin', h: admin_h, shared: true }
				];
				const ids = [doomed.id, live.id];
				/** Every listing form, each with the ids it answers `h` among `ids`. */
				const listings = async (
					h: Headers,
					shared: boolean
				): Promise<Array<[string, Array<string>]>> => {
					const forms: Array<[string, Array<string>]> = [
						['cell_list', await list_ids(fixture, h, {})],
						['cell_list ids', await list_ids(fixture, h, { ids })],
						['cell_field_list forward', await field_ends(fixture, h, { source_id: parent.id })],
						['cell_field_list reverse', await field_ends(fixture, h, { target_id: far.id })],
						['cell_member_list forward', await item_ends(fixture, h, { list_id: parent.id })],
						['cell_member_list reverse', await item_ends(fixture, h, { member_id: far.id })]
					];
					if (shared) {
						forms.push(['shared_with', await list_ids(fixture, h, { shared_with: 'me' })]);
					}
					return forms.map(([form, got]) => [form, ids.filter((id) => got.includes(id))]);
				};

				// the control: before the delete, every form lists both
				for (const { label, h, shared } of callers) {
					for (const [form, got] of await listings(h, shared)) {
						assert.deepStrictEqual(got, ids, `${label} ${form}: before the delete`);
					}
				}

				expect_output(
					await call(fixture, 'cell_delete', { cell_id: doomed.id }, owner_h),
					CellDeleteOutput
				);

				for (const { label, h, shared } of callers) {
					for (const [form, got] of await listings(h, shared)) {
						assert.deepStrictEqual(got, [live.id], `${label} ${form}: the deleted cell listed`);
					}
					const gone = await call(fixture, 'cell_get', { id: doomed.id }, h);
					assert.strictEqual(gone.status, 404, `${label} cell_get: ${JSON.stringify(gone)}`);
					assert.strictEqual(error_reason(gone), ERROR_CELL_NOT_FOUND, `${label} cell_get`);
				}
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"shared_with: 'me' leaves out a cell the caller owns that grants its own role",
			async () => {
				const fixture = await setup_test();
				const holder = fixture.extra_accounts[CELL_ROLE_HOLDER_USERNAME];
				assert.ok(holder, `fixture must seed the ${CELL_ROLE_HOLDER_USERNAME} extra account`);
				const holder_h = holder.create_session_headers();
				const other = await fixture.create_account({ username: 'rules_shared_other' });
				const other_h = other.create_session_headers();

				// an owner can't grant itself, so the holder grants its own role
				const own = await create(fixture, holder_h, { kind: 'note' });
				await grant_role(fixture, holder_h, own.id);
				// the control: another owner's cell carrying the same grant
				const theirs = await create(fixture, other_h, { kind: 'note' });
				await grant_role(fixture, other_h, theirs.id);

				const shared = await list_ids(fixture, holder_h, { shared_with: 'me' });
				assert.ok(shared.includes(theirs.id), "another owner's role-granted cell is shared");
				assert.ok(!shared.includes(own.id), 'a cell the caller owns is never shared with it');
				const general = await list_ids(fixture, holder_h, {});
				assert.ok(
					general.includes(own.id) && general.includes(theirs.id),
					'the general list has both'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations', 'account_lifecycle']),
			'a system cell is edited by a global admin alone: a purged owner leaves its editor grant viewing',
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'rules_system_owner' });
				const editor = await fixture.create_account({ username: 'rules_system_editor' });
				const owner_h = owner.create_session_headers();
				const editor_h = editor.create_session_headers();
				const admin_h = fixture.create_session_headers();

				const cell = await create(fixture, owner_h, { kind: 'note' });
				await grant_actor(fixture, owner_h, cell.id, editor.actor.id, 'editor');
				// the control: the grant edits while the cell has an owner
				const edited = expect_output(
					await call(fixture, 'cell_update', { cell_id: cell.id, data: { label: 'a' } }, editor_h),
					CellUpdateOutput
				);
				assert.strictEqual(edited.cell.updated_by, editor.actor.id);

				// `created_by` is `ON DELETE SET NULL`: the purge makes it a system cell
				await cross_account_purge(fixture, rpc_path, owner.account.id);

				const seen = expect_output(
					await call(fixture, 'cell_get', { id: cell.id }, editor_h),
					CellGetOutput
				);
				assert.strictEqual(seen.cell.created_by, null, 'the purge leaves a system cell');
				assert.strictEqual(seen.can_edit, false, 'an editor grant on a system cell gives view');

				const refused = await call(
					fixture,
					'cell_update',
					{ cell_id: cell.id, data: { label: 'b' } },
					editor_h
				);
				assert.strictEqual(refused.status, 404, `the grantee's edit: ${JSON.stringify(refused)}`);
				assert.strictEqual(error_reason(refused), ERROR_CELL_NOT_FOUND);

				const by_admin = expect_output(
					await call(fixture, 'cell_update', { cell_id: cell.id, data: { label: 'c' } }, admin_h),
					CellUpdateOutput
				);
				assert.strictEqual(by_admin.cell.updated_by, fixture.actor.id);
				assert.deepStrictEqual(by_admin.cell.data, { label: 'c' });
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"a grantee revokes its own grant, and no other grantee's on the same cell",
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'rules_revoke_owner' });
				const editor = await fixture.create_account({ username: 'rules_revoke_editor' });
				const viewer = await fixture.create_account({ username: 'rules_revoke_viewer' });
				const owner_h = owner.create_session_headers();
				const editor_h = editor.create_session_headers();
				const viewer_h = viewer.create_session_headers();

				const cell = await create(fixture, owner_h, { kind: 'note' });
				const grant_to = async (cell_id: string, who: Account, level: 'viewer' | 'editor') =>
					expect_output(
						await call(
							fixture,
							'cell_grant_create',
							{ cell_id, level, principal: { kind: 'actor', actor_id: who.actor.id } },
							owner_h
						),
						CellGrantCreateOutput
					).grant.id;
				const editor_grant = await grant_to(cell.id, editor, 'editor');
				const viewer_grant = await grant_to(cell.id, viewer, 'viewer');
				const revoke = (grant_id: string, h: Headers) =>
					call(fixture, 'cell_grant_revoke', { grant_id }, h);
				const reads = async (h: Headers): Promise<number> =>
					(await call(fixture, 'cell_get', { id: cell.id }, h)).status;

				// another grantee's grant answers the 404 mask, whatever the revoker's level
				for (const [label, grant_id, h] of [
					['the editor revoking the viewer', viewer_grant, editor_h],
					['the viewer revoking the editor', editor_grant, viewer_h]
				] as const) {
					const refused = await revoke(grant_id, h);
					assert.strictEqual(refused.status, 404, `${label}: ${JSON.stringify(refused)}`);
					assert.strictEqual(error_reason(refused), ERROR_CELL_GRANT_NOT_FOUND, label);
				}
				assert.strictEqual(await reads(editor_h), 200, 'the editor still reads the cell');
				assert.strictEqual(await reads(viewer_h), 200, 'the viewer still reads the cell');

				// its own grant goes, and with it the only thing that admitted it
				const own = expect_output(await revoke(editor_grant, editor_h), CellGrantRevokeOutput);
				assert.strictEqual(own.still_admitted, false, 'a private cell admits no one ungranted');
				assert.strictEqual(await reads(editor_h), 404, "the editor's own revoke took");
				assert.strictEqual(await reads(viewer_h), 200, "the viewer's grant stays");

				// the control: on a public cell the revoker is still admitted
				const open = await create(fixture, owner_h, { kind: 'note', visibility: 'public' });
				const open_grant = await grant_to(open.id, viewer, 'viewer');
				const kept = expect_output(await revoke(open_grant, viewer_h), CellGrantRevokeOutput);
				assert.strictEqual(kept.still_admitted, true, 'a public cell still admits the revoker');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"a root's owner reads another's private contribution under it as a missing cell",
			async () => {
				const fixture = await setup_test();
				const owner = await fixture.create_account({ username: 'rules_root_owner' });
				const author = await fixture.create_account({ username: 'rules_root_author' });
				const owner_h = owner.create_session_headers();
				const author_h = author.create_session_headers();

				const root = await create(fixture, owner_h, { kind: 'note', visibility: 'public' });
				const contribution = await create(fixture, author_h, {
					kind: 'note',
					parent_id: root.id
				});
				assert.strictEqual(contribution.root_id, root.id, 'the contribution is under the root');
				assert.strictEqual(contribution.visibility, 'private', 'the contribution is private');

				// the root's owner manages the root, but nothing admits it to the
				// contribution
				const hidden = await call(fixture, 'cell_get', { id: contribution.id }, owner_h);
				assert.strictEqual(hidden.status, 404, `the root's owner: ${JSON.stringify(hidden)}`);
				assert.strictEqual(error_reason(hidden), ERROR_CELL_NOT_FOUND, "the root's owner");

				// the control: a grant admits the owner, so the cell is there to read
				await grant_actor(fixture, author_h, contribution.id, owner.actor.id, 'viewer');
				expect_output(
					await call(fixture, 'cell_get', { id: contribution.id }, owner_h),
					CellGetOutput
				);
			}
		);
	});
};
