/**
 * A `cell_create` or `cell_clone` in flight while its caller's account is purged:
 * authorized before the purge, held before its transaction begins, then released
 * once the purge has committed.
 *
 * Neither verb locks the caller's account, and `cell.created_by` has no foreign
 * key, so the write commits a cell whose byline names nobody and which a global
 * admin alone manages. A caller holding a role grant is refused: its grants are
 * read again before the commit, and the purge took them.
 *
 * The two transactions open at once are in `db/cell_queries.races.db.test.ts`.
 *
 * @module
 */

import { assert, test } from 'vitest';

import {
	cell_clone_action_spec,
	cell_create_action_spec,
	cell_delete_action_spec,
	cell_get_action_spec
} from '#lib/auth/cell_action_specs.ts';
import { query_purge_account } from '#lib/auth/account_queries.ts';
import { ERROR_ROLE_REVOKED } from '#lib/http/error_schemas.ts';
import type { TestAccount } from '#lib/testing/test_app.ts';

import { describe_db } from '../cell_db_fixture.ts';
import { create_gated_db } from '../gated_db.ts';
import { call, create_cell, create_cell_test_app, ROLE_MEMBER } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';

describe_db('a cell made across a purge of its caller', (get_db) => {
	const setup = async (caller_roles: Array<string>) => {
		const gated = create_gated_db(get_db());
		const app = await create_cell_test_app(() => gated.db);
		const caller = await app.create_account({ username: 'purged_caller', roles: caller_roles });
		const bystander = await app.create_account({ username: 'purge_bystander' });
		const source = await create_cell(app, {
			data: { v: 1 },
			visibility: 'public',
			headers: bystander.create_session_headers()
		});
		const send = {
			cell_create: (who: TestAccount) =>
				call(app, cell_create_action_spec, { data: { v: 1 } }, who.create_session_headers()),
			cell_clone: (who: TestAccount) =>
				call(app, cell_clone_action_spec, { original_id: source.id }, who.create_session_headers())
		};
		/** Send `method` as the caller, and purge the account before its transaction begins. */
		const across_purge = async (method: keyof typeof send) => {
			const held = gated.hold_begin();
			const answer = send[method](caller);
			try {
				const early = await Promise.race([held.reached, answer]);
				assert.isUndefined(early, `answered before its transaction: ${JSON.stringify(early)}`);
				assert.ok(await query_purge_account({ db: get_db() }, caller.account.id), 'the purge');
			} finally {
				held.release();
			}
			return answer;
		};
		return { app, caller, bystander, across_purge };
	};

	for (const method of ['cell_create', 'cell_clone'] as const) {
		test(`${method} commits, and only a global admin manages the cell`, async () => {
			const s = await setup([]);
			const answer = await s.across_purge(method);
			assert.ok(answer.ok, JSON.stringify(answer));
			const { cell } = answer.result;
			assert.strictEqual(cell.created_by, s.caller.actor.id);

			const hidden = await call(
				s.app,
				cell_get_action_spec,
				{ id: cell.id },
				s.bystander.create_session_headers()
			);
			assert.strictEqual(hidden.status, 404, 'the cell opens to nobody else');
			const admin_headers = s.app.create_session_headers();
			const read = await call(s.app, cell_get_action_spec, { id: cell.id }, admin_headers);
			assert.ok(read.ok, JSON.stringify(read));
			assert.strictEqual(read.result.cell.created_by, s.caller.actor.id);
			assert.isTrue(read.result.can_grant);
			const deleted = await call(
				s.app,
				cell_delete_action_spec,
				{ cell_id: cell.id },
				admin_headers
			);
			assert.ok(deleted.ok, JSON.stringify(deleted));
		});

		test(`${method} by a caller holding a role grant is refused, writing nothing`, async () => {
			const s = await setup([ROLE_MEMBER]);
			const answer = await s.across_purge(method);
			assert.ok(!answer.ok, JSON.stringify(answer));
			assert.strictEqual(answer.status, 403);
			assert.strictEqual(error_reason(answer), ERROR_ROLE_REVOKED);
			const rows = await get_db().query('SELECT id FROM cell WHERE created_by = $1', [
				s.caller.actor.id
			]);
			assert.strictEqual(rows.length, 0);
		});
	}
});
