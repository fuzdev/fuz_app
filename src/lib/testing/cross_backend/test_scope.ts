import '../assert_dev_env.ts';

/**
 * Live scopes for the scoped cross suites. The grant verbs refuse a scoped
 * grant or offer whose scope doesn't exist (`grant_scope_exists`), so a suite
 * that scopes a grant makes the scope first, through the backend's own wire.
 *
 * @module
 */

import { assert } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';

import { CellCreateOutput } from '../../auth/cell_action_specs.ts';
import type { Uuid } from '../../primitive_schemas.ts';
import { cross_rpc_call } from './cross_rpc.ts';
import type { TestFixture } from './setup.ts';
import { SPINE_RPC_PATH, SPINE_SCOPE_KIND } from './spine_surface_constants.ts';

/**
 * Makes a live scope of the kind a suite scopes its grants at, returning its
 * id. A consumer whose scope kind isn't the spine's passes its own (a
 * classroom made through its own verb).
 */
export type CreateTestScope = (fixture: TestFixture) => Promise<Uuid>;

/**
 * The spine binaries' scope: a `SPINE_SCOPE_KIND` cell, created by the fixture's
 * keeper through `cell_create`.
 *
 * @param rpc_path - the RPC endpoint `cell_create` is mounted on
 * @returns the scope maker
 */
export const create_spine_space_scope =
	(rpc_path: string = SPINE_RPC_PATH): CreateTestScope =>
	async (fixture) => {
		const created = await cross_rpc_call(
			fixture.transport,
			rpc_path,
			'cell_create',
			{ kind: SPINE_SCOPE_KIND, data: {} },
			fixture.create_session_headers()
		);
		assert.ok(created.ok, `cell_create for a scope failed: ${JSON.stringify(created)}`);
		return parse_or_throw(CellCreateOutput, created.result).cell.id;
	};

/**
 * Tears down a scope `CreateTestScope` made — what a consumer's scope delete
 * does — so a suite can show what the teardown ends: every grant at the scope
 * revoked and every pending offer there superseded, reason `scope_destroyed`
 * (`query_role_grant_revoke_for_scope`, with the rows
 * `emit_scope_teardown_audits` writes).
 */
export type DeleteTestScope = (fixture: TestFixture, scope_id: Uuid) => Promise<void>;

/**
 * Soft-deletes a `create_spine_space_scope` cell through `cell_delete`, as its
 * keeper — a teardown, since `space` is the spine's cell-backed scope kind
 * (`create_cell_scope_kind`).
 *
 * @param rpc_path - the RPC endpoint `cell_delete` is mounted on
 * @returns the scope ender
 */
export const delete_spine_space_scope =
	(rpc_path: string = SPINE_RPC_PATH): DeleteTestScope =>
	async (fixture, scope_id) => {
		const deleted = await cross_rpc_call(
			fixture.transport,
			rpc_path,
			'cell_delete',
			{ cell_id: scope_id },
			fixture.create_session_headers()
		);
		assert.ok(deleted.ok, `cell_delete of a scope failed: ${JSON.stringify(deleted)}`);
	};
