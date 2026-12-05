/**
 * The pre-commit reconfirm of a request's role snapshot
 * (`confirm_role_grants_active`) through the action dispatcher.
 *
 * - **What stands** (every driver): `query_role_grant_lock_active` keeps an
 *   active grant and one the acting actor revoked in this transaction
 *   (`revoked_by` it, `revoked_at = NOW()`), and drops one revoked by another
 *   actor in this same transaction, so `revoked_at` alone can't stand it, and
 *   one the actor revoked before this transaction began, so `revoked_by`
 *   alone can't. A self-revoke through the dispatcher commits.
 * - **A real revoke held at its commit** (PostgreSQL): the keeper's
 *   `role_grant_revoke` of an admin's grant, held after its writes; the
 *   admin's `role_grant_assign` waits on it, then is refused 403
 *   `role_revoked`, mints nothing, and leaves a failure row.
 *
 * Row-lock contention needs concurrent transactions on real `pg` connections
 * (the in-memory drivers run transactions serially), so the held case runs on
 * `pg_factory` only. The cross-spine pins are
 * `src/test/cross_backend/lock_pins.cross.test.ts`.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';

import { create_test_app } from '#lib/testing/test_app.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { query_role_grant_lock_active } from '#lib/auth/role_grant_queries.ts';
import { auth_integration_truncate_tables } from '#lib/testing/db.ts';
import { create_describe_db } from '#lib/testing/describe_db.ts';
import { rpc_call } from '#lib/testing/rpc_helpers.ts';
import { ERROR_ROLE_REVOKED } from '#lib/http/error_schemas.ts';
import type { Db } from '#lib/db/db.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db, pg_factory } from '../db_fixture.ts';
import { create_gated_db } from '../gated_db.ts';
import {
	RPC_PATH,
	create_route_specs,
	session_cookie_name
} from './role_grant_offer_test_helpers.ts';

const describe_pg = create_describe_db(pg_factory, auth_integration_truncate_tables);

/** The id of `actor_id`'s active global `admin` grant. */
const admin_grant_of = async (db: Db, actor_id: Uuid): Promise<Uuid> => {
	const row = await db.query_one<{ id: Uuid }>(
		`SELECT id FROM role_grant
		 WHERE actor_id = $1 AND role = $2 AND scope_id IS NULL AND revoked_at IS NULL`,
		[actor_id, ROLE_ADMIN]
	);
	assert.ok(row, 'an active admin grant');
	return row.id;
};

describe_db('the role snapshot reconfirm', (get_db) => {
	test('stands an active grant and the acting actor’s own revoke in this transaction, nothing else', async () => {
		const db = get_db();
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		const self = await test_app.create_account({ username: 'snapshot_self', roles: [ROLE_ADMIN] });
		const other = test_app.backend.actor.id;
		const grant = async (role: string): Promise<Uuid> => {
			const row = await db.query_one<{ id: Uuid }>(
				`INSERT INTO role_grant (actor_id, role) VALUES ($1, $2) RETURNING id`,
				[self.actor.id, role]
			);
			assert.ok(row);
			return row.id;
		};
		const active = await admin_grant_of(db, self.actor.id);
		const own_now = await grant('snapshot_own_now');
		const other_now = await grant('snapshot_other_now');
		const own_before = await grant('snapshot_own_before');
		// revoked before this transaction began, by the actor itself
		await db.query(
			`UPDATE role_grant SET revoked_at = '2000-01-01T00:00:00Z', revoked_by = $2 WHERE id = $1`,
			[own_before, self.actor.id]
		);
		const standing = await db.transaction(async (tx) => {
			await tx.query(`UPDATE role_grant SET revoked_at = NOW(), revoked_by = $2 WHERE id = $1`, [
				own_now,
				self.actor.id
			]);
			await tx.query(`UPDATE role_grant SET revoked_at = NOW(), revoked_by = $2 WHERE id = $1`, [
				other_now,
				other
			]);
			return query_role_grant_lock_active(
				{ db: tx },
				[active, own_now, other_now, own_before],
				self.actor.id
			);
		});
		assert.deepStrictEqual(new Set(standing), new Set([active, own_now]));
	});

	test('a self-revoke through the dispatcher commits', async () => {
		const db = get_db();
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		const admin = await test_app.create_account({ username: 'self_revoker', roles: [ROLE_ADMIN] });
		const grant = await admin_grant_of(db, admin.actor.id);
		const res = await rpc_call({
			app: test_app.app,
			path: RPC_PATH,
			method: 'role_grant_revoke',
			params: { actor_id: admin.actor.id, role_grant_id: grant },
			headers: admin.create_session_headers()
		});
		assert.ok(res.ok, JSON.stringify(res));
		const row = await db.query_one<{ revoked_by: Uuid | null }>(
			`SELECT revoked_by FROM role_grant WHERE id = $1 AND revoked_at IS NOT NULL`,
			[grant]
		);
		assert.strictEqual(row?.revoked_by, admin.actor.id, 'the revoke committed');
	});
});

describe_pg('the role snapshot reconfirm across a real revoke', (get_db) => {
	test('an assign across a role_grant_revoke held at its commit is refused 403 role_revoked', async () => {
		const gated = create_gated_db(get_db());
		const db = gated.db;
		const test_app = await create_test_app({ session_cookie_name, create_route_specs, db });
		const admin = await test_app.create_account({ username: 'held_admin', roles: [ROLE_ADMIN] });
		const recipient = await test_app.create_account({ username: 'held_recipient' });
		const grant = await admin_grant_of(db, admin.actor.id);
		const call = (method: string, params: unknown, headers: Record<string, string>) =>
			rpc_call({ app: test_app.app, path: RPC_PATH, method, params, headers });

		const held = gated.hold_commit();
		const revoke = call(
			'role_grant_revoke',
			{ actor_id: admin.actor.id, role_grant_id: grant },
			test_app.create_session_headers()
		);
		let assign: ReturnType<typeof call> | undefined;
		try {
			await held.reached;
			assign = call(
				'role_grant_assign',
				{ to_account_id: recipient.account.id, role: ROLE_ADMIN },
				admin.create_session_headers()
			);
			// the assign waits on the revoke's locks (the admin's account row)
			for (let i = 0; ; i++) {
				const waiting = await get_db().query_one<{ n: string }>(
					`SELECT count(*) AS n FROM pg_stat_activity
					 WHERE datname = current_database() AND wait_event_type = 'Lock'`
				);
				if (Number(waiting?.n ?? 0) > 0) break;
				assert.isBelow(i, 500, 'the assign waits on the held revoke');
				await wait(10);
			}
		} finally {
			held.release();
		}
		const revoked = await revoke;
		assert.ok(revoked.ok, JSON.stringify(revoked));
		const assigned = await assign;
		assert.ok(assigned && !assigned.ok, JSON.stringify(assigned));
		assert.strictEqual(assigned.status, 403);
		assert.deepStrictEqual(assigned.error.data, { reason: ERROR_ROLE_REVOKED });
		const minted = await db.query_one<{ n: string }>(
			`SELECT count(*) AS n FROM role_grant rg JOIN actor act ON act.id = rg.actor_id
			 WHERE act.account_id = $1`,
			[recipient.account.id]
		);
		assert.strictEqual(Number(minted?.n), 0, 'nothing minted');
		const rows = await db.query<{ event_type: string; account_id: string; metadata: unknown }>(
			`SELECT event_type, account_id, metadata FROM audit_log
			 WHERE outcome = 'failure' OR event_type = 'role_grant_create' ORDER BY seq`
		);
		assert.deepStrictEqual(
			rows,
			[
				{
					event_type: 'role_snapshot_refused',
					account_id: admin.account.id,
					metadata: { surface: 'action', name: 'role_grant_assign', revoked_grant_ids: [grant] }
				}
			],
			'the success row rolled back; the refusal is recorded once'
		);
	});
});
