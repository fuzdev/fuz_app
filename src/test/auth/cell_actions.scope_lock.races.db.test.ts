/**
 * `cell_delete` against a scoped grant at the cell it deletes, real `pg` only
 * (`FUZ_TEST_POSTGRES_URL`): the in-memory drivers have one connection, so a
 * second transaction would queue behind the held one whatever it locks.
 *
 * A cell may be a scope (`create_cell_scope_kind`), so `cell_delete` takes
 * the cell's scope lock exclusive (`query_scope_lock_exclusive`) before its
 * row, after its manage gate. `role_grant_assign` takes it shared before it
 * reads the scope, so the two are ordered:
 *
 * - **A delete held uncommitted** — an assign at the cell waits on it, then
 *   reads the cell gone and answers 404 `role_grant_scope_not_found`, writing
 *   no grant.
 * - **An assign held uncommitted** — the delete waits on it, then deletes the
 *   cell and, the cell being a registered cell-backed scope, revokes the grant
 *   committed first (`query_role_grant_revoke_for_scope`). Where the kind's
 *   `exists` is hand-written over cells (no `cell_kind`), the delete revokes
 *   nothing and the grant stays. The teardown's rows and the cells it spares
 *   are `cell_actions.scope_teardown.db.test.ts`.
 *
 * Twin of the Rust `fuz_cell_actions` `tests/cell_delete_scope_lock.rs`.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { create_role_registry } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_cell_scope_kind } from '#lib/auth/grant_scope.ts';
import { query_cell_live_of_kind } from '#lib/db/cell_queries.ts';
import { GRANT_PATH_ADMIN } from '#lib/auth/grant_path_schema.ts';
import { create_role_grant_offer_actions } from '#lib/auth/role_grant_offer_actions.ts';
import {
	ERROR_ROLE_GRANT_SCOPE_NOT_FOUND,
	role_grant_assign_action_spec
} from '#lib/auth/role_grant_offer_action_specs.ts';
import { cell_delete_action_spec } from '#lib/auth/cell_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { auth_integration_truncate_tables } from '#lib/testing/db.ts';
import { create_describe_db } from '#lib/testing/describe_db.ts';
import { CELL_DROP_TABLES } from '#lib/db/cell_ddl.ts';
import { FACT_DROP_TABLES } from '#lib/db/fact_ddl.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { create_cell_test_app, create_cell, call } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import { pg_factory } from '../cell_db_fixture.ts';
import { create_gated_db, type GatedDb } from '../gated_db.ts';
import { race } from '../lock_race.ts';

/** The scope kind whose scopes are live `space` cells. */
const SCOPE_KIND = 'space';

/** Admin-grantable at a `space`. */
const ROLE = 'member';

const role_specs = [
	{ name: ROLE, grant_paths: [GRANT_PATH_ADMIN], applicable_scope_kinds: [SCOPE_KIND] }
];

/** `space` a cell-backed scope kind: its cell's delete tears it down. */
const roles = create_role_registry(role_specs, {
	scope_kinds: create_scope_kind_registry({ [SCOPE_KIND]: create_cell_scope_kind(SCOPE_KIND) })
});

/** `space` resolved by a hand-written `exists` over cells: no teardown. */
const roles_hand_written = create_role_registry(role_specs, {
	scope_kinds: create_scope_kind_registry({
		[SCOPE_KIND]: {
			exists: (deps, scope_id) => query_cell_live_of_kind(deps, scope_id, SCOPE_KIND)
		}
	})
});

const describe_pg = create_describe_db(pg_factory, [
	...CELL_DROP_TABLES,
	...FACT_DROP_TABLES,
	...auth_integration_truncate_tables
]);

describe_pg('cell_delete takes the cell scope lock', (get_db) => {
	/**
	 * The bootstrapped admin owns a `space` cell and assigns `ROLE` there to
	 * `recipient`.
	 */
	const setup = async (gated: GatedDb, registry = roles) => {
		const app = await create_cell_test_app(() => gated.db, {
			roles: registry,
			extra_actions: (ctx) => create_role_grant_offer_actions(ctx.deps, { roles: registry })
		});
		const recipient = await app.create_account({ username: 'scope_lock_recipient' });
		const { id: space } = await create_cell(app, { kind: SCOPE_KIND, data: {} });
		const headers = app.create_session_headers();
		const del = () => call(app, cell_delete_action_spec, { cell_id: space }, headers);
		const assign = () =>
			call(
				app,
				role_grant_assign_action_spec,
				{
					to_account_id: recipient.account.id,
					role: ROLE,
					scope_kind: SCOPE_KIND,
					scope_id: space
				},
				headers
			);
		const count = async (sql: string, params: Array<unknown>): Promise<number> =>
			(await gated.db.query<{ n: number }>(sql, params))[0]!.n;
		/** Unrevoked grants at `scope_id`. */
		const active_grants = (scope_id: Uuid) =>
			count(
				'SELECT count(*)::int AS n FROM role_grant WHERE scope_id = $1 AND revoked_at IS NULL',
				[scope_id]
			);
		const deleted = async (cell_id: Uuid) =>
			(await count('SELECT count(*)::int AS n FROM cell WHERE id = $1 AND deleted_at IS NOT NULL', [
				cell_id
			])) === 1;
		return { app, space, del, assign, active_grants, deleted };
	};

	test('an assign at the cell waits on an uncommitted delete, then answers 404', async () => {
		const gated = create_gated_db(get_db());
		const s = await setup(gated);
		try {
			const r = await race(gated, gated.db, s.del, s.assign);
			assert.ok(r.first.ok, JSON.stringify(r.first));
			assert.ok(r.waited, 'the assign waits on the delete');
			assert.ok(!r.second.ok, `the assign is refused: ${JSON.stringify(r.second)}`);
			assert.strictEqual(r.second.status, 404);
			assert.strictEqual(r.second.error.code, JSONRPC_ERROR_CODES.not_found);
			assert.strictEqual(error_reason(r.second), ERROR_ROLE_GRANT_SCOPE_NOT_FOUND);
			assert.strictEqual(await s.active_grants(s.space), 0, 'no grant at the deleted cell');
		} finally {
			await s.app.cleanup();
		}
	});

	test('a delete waits on an uncommitted assign at the cell, then revokes the grant', async () => {
		const gated = create_gated_db(get_db());
		const s = await setup(gated);
		try {
			const r = await race(gated, gated.db, s.assign, s.del);
			assert.ok(r.first.ok, JSON.stringify(r.first));
			assert.ok(r.waited, 'the delete waits on the assign');
			assert.ok(r.second.ok, JSON.stringify(r.second));
			assert.ok(await s.deleted(s.space));
			assert.strictEqual(
				await s.active_grants(s.space),
				0,
				'the teardown revokes the grant committed first'
			);
		} finally {
			await s.app.cleanup();
		}
	});

	test('a delete under a hand-written `exists` waits on the assign the same way and revokes nothing', async () => {
		const gated = create_gated_db(get_db());
		const s = await setup(gated, roles_hand_written);
		try {
			const r = await race(gated, gated.db, s.assign, s.del);
			assert.ok(r.first.ok, JSON.stringify(r.first));
			assert.ok(r.waited, 'the delete waits on the assign');
			assert.ok(r.second.ok, JSON.stringify(r.second));
			assert.ok(await s.deleted(s.space));
			assert.strictEqual(await s.active_grants(s.space), 1, 'the delete revokes nothing');
		} finally {
			await s.app.cleanup();
		}
	});
});
