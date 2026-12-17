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
 * it nothing, and `cell_proposal` and `cell_moderator` list a proposal only to
 * a caller holding no role at the root or a moderator one.
 *
 * One rule is held in-process only: **a scoped admin reviews nothing**. An
 * `admin` grant at a scope is no global admin, so it neither manages a root
 * nor reviews under it, but `admin` is global-only and no public verb writes
 * a scoped grant of it, so no request can make the caller the rule is about.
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
	CellProposalListOutput,
	CellReviewOutput,
	CellUpdateOutput,
	ERROR_CELL_NOT_FOUND,
	type CellJson
} from '../../auth/cell_action_specs.ts';
import { CellGrantCreateOutput } from '../../auth/cell_grant_action_specs.ts';
import { CellFieldListOutput, CellFieldSetOutput } from '../../auth/cell_field_action_specs.ts';
import { CellItemInsertOutput, CellItemListOutput } from '../../auth/cell_item_action_specs.ts';
import { RoleGrantAssignOutput } from '../../auth/role_grant_offer_action_specs.ts';
import { ROLE_ADMIN } from '../../auth/role_schema.ts';
import { requires, test_if } from './capabilities.ts';
import { CELL_EDITOR_ROLE, CELL_ROLE_HOLDER_USERNAME } from './cell_grant_role.ts';
import { cross_rpc_call, error_reason, expect_output, type RpcResult } from './cross_rpc.ts';
import { cross_account_purge } from './revocation_drivers.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import {
	SPINE_MODERATOR_ROLE,
	SPINE_PARTICIPANT_ROLE,
	SPINE_RPC_PATH,
	SPINE_SCOPE_KIND
} from './spine_surface_constants.ts';
import {
	PARTICIPATION_ROLE,
	SPACE_CELL_KIND,
	TEST_SPACE_POLICY
} from './test_cell_gated_create_authorize.ts';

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
 *   the admin), `cell_field_list` and `cell_item_list` in both directions,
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
 * - **listing a root's proposals needs a moderator role there** (with
 *   `capabilities.cell_gated_create`) — a holder of `SPINE_PARTICIPANT_ROLE`
 *   scoped to a `space` root lists none of another author's open proposals
 *   under it, by root, by cell or unfiltered, while a holder of
 *   `SPINE_MODERATOR_ROLE` there lists it each way.
 *
 * The owner-guard case seeds `CELL_ROLE_HOLDER_USERNAME` holding `role`, as
 * `describe_cell_grant_role_cross_tests` does; `describe_spine_cross_suites`
 * passes both suites `suite_roles.cell_grant`. Gated on
 * `capabilities.cell_relations` (the deleted-cell case also `cell_crud`, the
 * system-cell case also `account_lifecycle`), and the proposal case on
 * `capabilities.cell_gated_create`.
 *
 * `cell_clone`'s child load (`query_cell_load_many_within`) is not a listing
 * form here: the item list filters its ids first, so its deleted-cell clause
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

	/** The ids of the cells `cell_list` answers `h` with `params`. */
	const list_ids = async (
		fixture: Fixture,
		h: Headers,
		params: Record<string, unknown>
	): Promise<Array<string>> =>
		expect_output(
			await call(fixture, 'cell_list', { limit: CELL_LIST_LIMIT_MAX, ...params }, h),
			CellListOutput
		).cells.map((c) => c.id);

	/** The far ends of the fields `cell_field_list` answers `h` with `params`. */
	const field_ends = async (
		fixture: Fixture,
		h: Headers,
		params: { source_id: string } | { target_id: string }
	): Promise<Array<string>> =>
		expect_output(
			await call(fixture, 'cell_field_list', params, h),
			CellFieldListOutput
		).fields.map((f) => ('source_id' in params ? f.target_id : f.source_id));

	/** The far ends of the items `cell_item_list` answers `h` with `params`. */
	const item_ends = async (
		fixture: Fixture,
		h: Headers,
		params: { parent_id: string } | { child_id: string }
	): Promise<Array<string>> =>
		expect_output(await call(fixture, 'cell_item_list', params, h), CellItemListOutput).items.map(
			(i) => ('parent_id' in params ? i.child_id : i.parent_id)
		);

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
							'cell_item_insert',
							{ parent_id: parent.id, child_id: cell.id, position },
							owner_h
						),
						CellItemInsertOutput
					);
					expect_output(
						await call(
							fixture,
							'cell_item_insert',
							{ parent_id: cell.id, child_id: far.id, position: first },
							owner_h
						),
						CellItemInsertOutput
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
						['cell_item_list forward', await item_ends(fixture, h, { parent_id: parent.id })],
						['cell_item_list reverse', await item_ends(fixture, h, { child_id: far.id })]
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
			requires(capabilities, ['cell_gated_create']),
			"listing a root's proposals needs a moderator role there, not any role",
			async () => {
				const fixture = await setup_test();
				const admin_h = fixture.create_session_headers();
				const root = await create(fixture, admin_h, {
					kind: SPACE_CELL_KIND,
					policy: TEST_SPACE_POLICY,
					visibility: 'public'
				});
				const author = await fixture.create_account({
					username: 'rules_proposal_author',
					roles: [PARTICIPATION_ROLE]
				});
				const author_h = author.create_session_headers();
				const post = await create(fixture, author_h, {
					kind: 'post',
					data: { label: 'v0' },
					parent_id: root.id,
					visibility: 'public'
				});
				assert.strictEqual(post.review_state, 'pending', 'the space policy reviews a post');
				expect_output(
					await call(
						fixture,
						'cell_review',
						{ cell_id: post.id, verdict: 'admit', expected_revision: 0 },
						admin_h
					),
					CellReviewOutput
				);
				const staged = expect_output(
					await call(fixture, 'cell_update', { cell_id: post.id, data: { label: 'v1' } }, author_h),
					CellUpdateOutput
				);
				assert.ok(staged.proposal, 'the edit is staged');
				const proposal_id = staged.proposal.id;

				/** A fresh account holding `scoped_role` at the root, assigned by the keeper. */
				const holder_at_root = async (username: string, scoped_role: string) => {
					const who = await fixture.create_account({ username });
					expect_output(
						await call(
							fixture,
							'role_grant_assign',
							{
								to_account_id: who.account.id,
								role: scoped_role,
								scope_kind: SPINE_SCOPE_KIND,
								scope_id: root.id
							},
							admin_h
						),
						RoleGrantAssignOutput
					);
					return who.create_session_headers();
				};
				const participant_h = await holder_at_root(
					'rules_root_participant',
					SPINE_PARTICIPANT_ROLE
				);
				const moderator_h = await holder_at_root('rules_root_moderator', SPINE_MODERATOR_ROLE);

				for (const params of [{ root_id: root.id }, { cell_id: post.id }, {}]) {
					const listed = async (h: Headers) =>
						expect_output(
							await call(fixture, 'cell_proposal_list', params, h),
							CellProposalListOutput
						).proposals.map((p) => p.id);
					const filter = JSON.stringify(params);
					assert.deepStrictEqual(await listed(moderator_h), [proposal_id], `moderator ${filter}`);
					assert.deepStrictEqual(await listed(participant_h), [], `participant ${filter}`);
				}
			}
		);
	});
};
