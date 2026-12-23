import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for role-shaped `cell_grant`s: a grant admits a
 * holder of its role at the grant's level, and not a non-holder. A role outside
 * the registry is refused at create (`cell_grant_unknown_role`), not stored.
 *
 * The role's holder is seeded through `extra_accounts`
 * (`CELL_ROLE_HOLDER_USERNAME`): the default `CELL_EDITOR_ROLE` has no grant path,
 * so an admin can't offer or assign it.
 *
 * Gated on `capabilities.cell_relations`.
 *
 * @module
 */

import { describe, assert } from 'vitest';

import {
	CellCreateOutput,
	CellDeleteOutput,
	CellGetOutput,
	CellListOutput,
	CellUpdateOutput
} from '../../auth/cell_action_specs.ts';
import {
	CellGrantCreateOutput,
	ERROR_CELL_GRANT_UNKNOWN_ROLE
} from '../../auth/cell_grant_action_specs.ts';
import { ROLE_ADMIN } from '../../auth/role_schema.ts';
import { requires, test_if } from './capabilities.ts';
import { cross_rpc_call, error_reason, expect_output } from './cross_rpc.ts';
import type { RpcPathCapabilityGatedCrossSuiteOptions } from './setup.ts';
import { SPINE_CELL_EDITOR_ROLE, SPINE_RPC_PATH } from './spine_surface_constants.ts';

/** The suite's default `role`, registered by both reference spines. */
export const CELL_EDITOR_ROLE = SPINE_CELL_EDITOR_ROLE;

/** Username the fixture seeds (via `extra_accounts`) holding the suite's `role`. */
export const CELL_ROLE_HOLDER_USERNAME = 'cell_role_holder';

/** A role string deliberately absent from the registry. */
const UNREGISTERED_ROLE = 'not_a_registered_role';

export interface CellGrantRoleCrossTestOptions extends RpcPathCapabilityGatedCrossSuiteOptions {
	/**
	 * The role the grants name. Default `CELL_EDITOR_ROLE`. The
	 * `CELL_ROLE_HOLDER_USERNAME` account must hold it, and the backend's cell
	 * role registry must know it.
	 *
	 * The call throws on `ROLE_ADMIN`: a global admin views and edits every cell without
	 * a grant. `ROLE_KEEPER` serves a backend with only the builtin roles, since keeper
	 * reach is not admin reach.
	 */
	readonly role?: string;
}

export const describe_cell_grant_role_cross_tests = (
	options: CellGrantRoleCrossTestOptions
): void => {
	const { setup_test, capabilities } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const role = options.role ?? CELL_EDITOR_ROLE;
	if (role === ROLE_ADMIN) {
		throw new Error(
			'describe_cell_grant_role_cross_tests: `role` must not be admin — an admin reaches every ' +
				'cell, so the holder cases would pass without the grant'
		);
	}

	describe('cell_grant role-shaped parity', () => {
		test_if(
			requires(capabilities, ['cell_relations']),
			'role grant admits a holder of the role and excludes a non-holder',
			async () => {
				const fixture = await setup_test();
				const t = fixture.transport;
				const owner = await fixture.create_account({ username: 'cell_role_owner' });
				const owner_h = owner.create_session_headers();
				const holder = fixture.extra_accounts[CELL_ROLE_HOLDER_USERNAME];
				assert.ok(holder, `fixture must seed the ${CELL_ROLE_HOLDER_USERNAME} extra account`);
				const stranger = await fixture.create_account({ username: 'cell_role_stranger' });

				// Owner creates a private cell (default visibility) and grants
				// view access to anyone holding the role.
				const created = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, owner_h),
					CellCreateOutput
				);
				const cell_id = created.cell.id;
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_grant_create',
						{ cell_id, level: 'viewer', principal: { kind: 'role', role } },
						owner_h
					),
					CellGrantCreateOutput
				);

				// Holder of the role is admitted through the role-shaped grant.
				const holder_view = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_get',
						{ id: cell_id },
						holder.create_session_headers()
					),
					CellGetOutput
				);
				assert.strictEqual(holder_view.cell.id, cell_id, 'holder sees the granted cell');

				// A non-holder sees the IDOR-mask 404 — the grant keys on the role,
				// not mere authentication.
				const stranger_view = await cross_rpc_call(
					t,
					rpc_path,
					'cell_get',
					{ id: cell_id },
					stranger.create_session_headers()
				);
				assert.ok(!stranger_view.ok, 'non-holder must not see the cell');
				assert.strictEqual(error_reason(stranger_view), 'cell_not_found');
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"cell_list shared_with:'me' admits through the role branch of the grant predicate",
			async () => {
				// The ungranted control cell catches a list answering with no
				// grant check, and the non-holder proves the branch keys on the
				// role, not on authentication.
				const fixture = await setup_test();
				const t = fixture.transport;
				const owner = await fixture.create_account({ username: 'cell_role_list_owner' });
				const owner_h = owner.create_session_headers();
				const holder = fixture.extra_accounts[CELL_ROLE_HOLDER_USERNAME];
				assert.ok(holder, `fixture must seed the ${CELL_ROLE_HOLDER_USERNAME} extra account`);
				const stranger = await fixture.create_account({ username: 'cell_role_list_stranger' });

				const granted = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: { label: 'role-shared' } },
						owner_h
					),
					CellCreateOutput
				);
				// control: same owner, same visibility, no grant — must stay out
				const ungranted = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_create',
						{ kind: 'note', data: { label: 'unshared control' } },
						owner_h
					),
					CellCreateOutput
				);
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_grant_create',
						{
							cell_id: granted.cell.id,
							level: 'viewer',
							principal: { kind: 'role', role }
						},
						owner_h
					),
					CellGrantCreateOutput
				);

				const holder_list = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_list',
						{ shared_with: 'me' },
						holder.create_session_headers()
					),
					CellListOutput
				);
				const holder_ids = holder_list.items.map((c) => c.id);
				assert.ok(
					holder_ids.includes(granted.cell.id),
					'the role-granted cell must reach a holder of the role via shared_with:me'
				);
				assert.ok(
					!holder_ids.includes(ungranted.cell.id),
					'the ungranted control cell must not — the semi-join is load-bearing'
				);

				const stranger_list = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_list',
						{ shared_with: 'me' },
						stranger.create_session_headers()
					),
					CellListOutput
				);
				assert.ok(
					!stranger_list.items.some((c) => c.id === granted.cell.id),
					'a non-holder must not be admitted through the role branch'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'role-shaped grant for an unregistered role is rejected at create',
			async () => {
				const fixture = await setup_test();
				const t = fixture.transport;
				const owner = await fixture.create_account({ username: 'cell_unknown_role_owner' });
				const owner_h = owner.create_session_headers();
				const created = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, owner_h),
					CellCreateOutput
				);
				const denied = await cross_rpc_call(
					t,
					rpc_path,
					'cell_grant_create',
					{
						cell_id: created.cell.id,
						level: 'viewer',
						principal: { kind: 'role', role: UNREGISTERED_ROLE }
					},
					owner_h
				);
				assert.ok(!denied.ok, 'granting an unregistered role must fail');
				assert.strictEqual(error_reason(denied), ERROR_CELL_GRANT_UNKNOWN_ROLE);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			'editor-level role grant admits content edit',
			async () => {
				const fixture = await setup_test();
				const t = fixture.transport;
				const owner = await fixture.create_account({ username: 'cell_role_edit_owner' });
				const owner_h = owner.create_session_headers();
				const holder = fixture.extra_accounts[CELL_ROLE_HOLDER_USERNAME];
				assert.ok(holder, `fixture must seed the ${CELL_ROLE_HOLDER_USERNAME} extra account`);

				const created = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, owner_h),
					CellCreateOutput
				);
				const cell_id = created.cell.id;
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_grant_create',
						{ cell_id, level: 'editor', principal: { kind: 'role', role } },
						owner_h
					),
					CellGrantCreateOutput
				);

				const edited = expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_update',
						{ cell_id, data: { label: 'by role editor' } },
						holder.create_session_headers()
					),
					CellUpdateOutput
				);
				assert.strictEqual(
					edited.cell.updated_by,
					holder.actor.id,
					'edit attributed to the holder'
				);
			}
		);

		test_if(
			requires(capabilities, ['cell_relations']),
			"editor-level role grant can't delete the cell",
			async () => {
				const fixture = await setup_test();
				const t = fixture.transport;
				const owner = await fixture.create_account({ username: 'cell_role_delete_owner' });
				const owner_h = owner.create_session_headers();
				const holder = fixture.extra_accounts[CELL_ROLE_HOLDER_USERNAME];
				assert.ok(holder, `fixture must seed the ${CELL_ROLE_HOLDER_USERNAME} extra account`);

				const created = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_create', { kind: 'note', data: {} }, owner_h),
					CellCreateOutput
				);
				const cell_id = created.cell.id;
				expect_output(
					await cross_rpc_call(
						t,
						rpc_path,
						'cell_grant_create',
						{ cell_id, level: 'editor', principal: { kind: 'role', role } },
						owner_h
					),
					CellGrantCreateOutput
				);

				// Deleting is the manage tier (admin or owner), which no grant gives.
				const denied = await cross_rpc_call(
					t,
					rpc_path,
					'cell_delete',
					{ cell_id },
					holder.create_session_headers()
				);
				assert.ok(!denied.ok, 'an editor must not delete the cell');
				assert.strictEqual(denied.status, 404);
				assert.strictEqual(error_reason(denied), 'cell_not_found');
				expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_get', { id: cell_id }, owner_h),
					CellGetOutput
				);

				const deleted = expect_output(
					await cross_rpc_call(t, rpc_path, 'cell_delete', { cell_id }, owner_h),
					CellDeleteOutput
				);
				assert.strictEqual(deleted.deleted, true, 'the owner still deletes it');
			}
		);
	});
};
