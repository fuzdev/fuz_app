/**
 * Two concurrent `role_grant_revoke`s of each other's global `admin` grant.
 *
 * Two admin accounts each revoke the other's grant at once: the last-admin
 * guard's locked count must serialize them, so exactly one revoke lands and
 * the other is refused 403 `cannot_revoke_last_admin` — never a deadlock
 * surfacing as a 500. A holder transaction locks both grants first so both
 * revokes park inside the guard's count, then releases them together.
 * Row-lock contention needs concurrent transactions on real `pg` connections
 * (the in-memory drivers run transactions serially), so this runs against
 * `pg_factory` only and skips when `FUZ_TEST_POSTGRES_URL` is unset. Twin of the
 * Rust `cross_revokes_of_the_last_two_admins_serialize` (`fuz_auth`).
 *
 * And a revoke of a tombstoned admin's grant across its undelete: the guard
 * reads whether the revokee is an active admin under the revokee's account
 * row, taken after the count has locked the active admins' rows in id order.
 * Across an undelete that tombstones the caller with it, the revoke is refused
 * as the last admin's; across an undelete that leaves the revokee the last
 * admin — the caller removed after its authorization, its transaction held
 * before it begins — refused too; across the same undelete and caller's
 * delete, the revokee's other admin actor, counted under its row, keeps it
 * counted and the revoke lands; and waiting at
 * another admin's row, the revoke holds nothing of the revokee's yet. Twins of
 * the Rust cases (`fuz_auth`).
 *
 * @module
 */

import { assert, test } from 'vitest';
import { create_deferred } from '@fuzdev/fuz_util/async.ts';

import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import type { Db } from '#lib/db/db.ts';
import type { DbInvariantExclusions } from '#lib/testing/db_invariant_queries.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import {
	ERROR_CANNOT_REVOKE_LAST_ADMIN,
	role_grant_revoke_action_spec
} from '#lib/auth/role_grant_offer_action_specs.ts';
import { auth_integration_truncate_tables } from '#lib/testing/db.ts';
import { create_describe_db } from '#lib/testing/describe_db.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { pg_factory } from '../db_fixture.ts';
import { create_gated_db } from '../gated_db.ts';
import { backend_pid, until_blocked_by, until_lock_waiters } from '../lock_race.ts';
import {
	RPC_PATH,
	create_route_specs,
	session_cookie_name
} from './role_grant_offer_test_helpers.ts';

const describe_pg = create_describe_db(pg_factory, auth_integration_truncate_tables);

const admin_grant_of = async (db: Db, actor_id: Uuid): Promise<Uuid> => {
	const row = await db.query_one<{ id: Uuid }>(
		`SELECT id FROM role_grant
		 WHERE actor_id = $1 AND role = $2 AND scope_id IS NULL AND revoked_at IS NULL`,
		[actor_id, ROLE_ADMIN]
	);
	assert.ok(row, 'an active admin grant');
	return row.id;
};

/**
 * The invariants an account tombstoned by query breaks: the delete's cascade
 * tombstones its actors and ends its credentials, which these tests skip.
 */
const TOMBSTONED_BY_QUERY: DbInvariantExclusions = {
	credential_of_tombstoned_account:
		'a test tombstones an account by query and leaves its credentials',
	actor_tombstone_disagrees_with_account:
		'a test tombstones an account by query and leaves its actors live'
};

/** A test app whose keeper has dropped out of the admin count. */
const create_app_without_keeper_admin = async (
	db: Db,
	exclude_db_invariants?: DbInvariantExclusions
): Promise<TestApp> => {
	const test_app = await create_test_app({
		session_cookie_name,
		create_route_specs,
		db,
		exclude_db_invariants
	});
	await db.query(`UPDATE role_grant SET revoked_at = NOW() WHERE id = $1`, [
		await admin_grant_of(db, test_app.backend.actor.id)
	]);
	return test_app;
};

const revoke = (
	test_app: TestApp,
	actor_id: Uuid,
	role_grant_id: Uuid,
	headers: Record<string, string>
) =>
	rpc_call_for_spec({
		app: test_app.app,
		path: RPC_PATH,
		spec: role_grant_revoke_action_spec,
		params: { actor_id, role_grant_id },
		headers
	});

const tombstone = async (db: Db, account_id: Uuid): Promise<void> => {
	await db.query(`UPDATE account SET deleted_at = NOW() WHERE id = $1`, [account_id]);
};

const is_active = async (db: Db, role_grant_id: Uuid): Promise<boolean> =>
	(
		await db.query<{ id: Uuid }>(`SELECT id FROM role_grant WHERE id = $1 AND revoked_at IS NULL`, [
			role_grant_id
		])
	).length === 1;

const live_admin_accounts = async (db: Db): Promise<number> =>
	Number(
		(
			await db.query<{ n: string }>(
				`SELECT COUNT(DISTINCT a.id) AS n FROM account a
				 JOIN actor act ON act.account_id = a.id
				 JOIN role_grant rg ON rg.actor_id = act.id
				 WHERE a.deleted_at IS NULL AND act.deleted_at IS NULL
				   AND rg.role = $1 AND rg.scope_id IS NULL AND rg.revoked_at IS NULL`,
				[ROLE_ADMIN]
			)
		)[0]!.n
	);

describe_pg('role_grant_revoke concurrent cross-revoke', (get_db) => {
	test('two admins revoking each other: one lands, the other is refused 403', async () => {
		const db = get_db();
		// the keeper drops out of the count, leaving exactly two admin accounts
		const test_app = await create_app_without_keeper_admin(db);
		const one = await test_app.create_account({ username: 'cross_admin_one', roles: [ROLE_ADMIN] });
		const two = await test_app.create_account({ username: 'cross_admin_two', roles: [ROLE_ADMIN] });
		const one_admin = await admin_grant_of(db, one.actor.id);
		const two_admin = await admin_grant_of(db, two.actor.id);

		// hold both grants so each revoke parks inside the guard's locked count
		const held = create_deferred<void>();
		const release = create_deferred<void>();
		const holder = db.transaction(async (tx) => {
			await tx.query(`SELECT id FROM role_grant WHERE id = ANY($1::uuid[]) FOR UPDATE`, [
				[one_admin, two_admin]
			]);
			held.resolve();
			await release.promise;
		});
		await Promise.race([held.promise, holder]);

		const revokes = Promise.all([
			revoke(test_app, two.actor.id, two_admin, one.create_session_headers()),
			revoke(test_app, one.actor.id, one_admin, two.create_session_headers())
		]);
		// a failure below must still free the holder's locks and settle the revokes,
		// or the shared database's later truncates and schema resets block on them
		try {
			// both revokes are waiting on the holder's row locks
			await until_lock_waiters(db, 2, 'both revokes reach the guard');
		} finally {
			release.resolve();
			await holder.catch(() => {});
			await revokes.catch(() => {});
		}
		await holder;

		const results = await revokes;
		const landed = results.filter((r) => r.ok);
		const refused = results.filter((r) => !r.ok);
		assert.strictEqual(landed.length, 1, JSON.stringify(results));
		assert.strictEqual(refused.length, 1, JSON.stringify(results));
		const [refusal] = refused;
		assert.ok(refusal && !refusal.ok);
		assert.strictEqual(refusal.status, 403, JSON.stringify(refusal));
		assert.deepStrictEqual(refusal.error.data, { reason: ERROR_CANNOT_REVOKE_LAST_ADMIN });

		const active = await db.query<{ id: Uuid }>(
			`SELECT id FROM role_grant WHERE id = ANY($1::uuid[]) AND revoked_at IS NULL`,
			[[one_admin, two_admin]]
		);
		assert.strictEqual(active.length, 1, 'one admin grant survives');
	});
});

describe_pg('role_grant_revoke of a tombstoned admin', (get_db) => {
	test('a revoke of a tombstoned admin across its undelete, the caller tombstoned, is refused', async () => {
		const db = get_db();
		const test_app = await create_app_without_keeper_admin(db, TOMBSTONED_BY_QUERY);
		const caller = await test_app.create_account({
			username: 'undelete_caller',
			roles: [ROLE_ADMIN]
		});
		const target = await test_app.create_account({
			username: 'undelete_target',
			roles: [ROLE_ADMIN]
		});
		const target_admin = await admin_grant_of(db, target.actor.id);
		await tombstone(db, target.account.id);

		// the undelete and the caller's delete, uncommitted: their UPDATEs hold both
		// account rows, and the caller's session still authenticates on what's committed
		const held = create_deferred<void>();
		const release = create_deferred<void>();
		const holder = db.transaction(async (tx) => {
			await tx.query(`UPDATE account SET deleted_at = NULL, deleted_by = NULL WHERE id = $1`, [
				target.account.id
			]);
			await tx.query(`UPDATE account SET deleted_at = NOW() WHERE id = $1`, [caller.account.id]);
			held.resolve();
			await release.promise;
		});
		await Promise.race([held.promise, holder]);

		const revoked = revoke(
			test_app,
			target.actor.id,
			target_admin,
			caller.create_session_headers()
		);
		try {
			await until_lock_waiters(db, 1, "the revoke waits at the caller's row");
		} finally {
			release.resolve();
			await holder.catch(() => {});
			await revoked.catch(() => {});
		}
		await holder;

		const result = await revoked;
		assert.ok(!result.ok, `the revoke went through: ${JSON.stringify(result)}`);
		assert.strictEqual(result.status, 403, JSON.stringify(result));
		assert.deepStrictEqual(result.error.data, { reason: ERROR_CANNOT_REVOKE_LAST_ADMIN });
		assert.ok(await is_active(db, target_admin), "the last admin's grant stands");
		assert.strictEqual(await live_admin_accounts(db), 1, 'an admin is left');
	});

	test("a revoke across an undelete counts the revokee's other admin actor", async () => {
		const db = get_db();
		const test_app = await create_app_without_keeper_admin(db, TOMBSTONED_BY_QUERY);
		const caller = await test_app.create_account({
			username: 'two_actor_caller',
			roles: [ROLE_ADMIN]
		});
		const target = await test_app.create_account({
			username: 'two_actor_target',
			roles: [ROLE_ADMIN]
		});
		const target_admin = await admin_grant_of(db, target.actor.id);
		const other_actor = await db.query_one<{ id: Uuid }>(
			`INSERT INTO actor (account_id, name) VALUES ($1, 'two_actor_target_b') RETURNING id`,
			[target.account.id]
		);
		assert.ok(other_actor);
		const other_admin = await db.query_one<{ id: Uuid }>(
			`INSERT INTO role_grant (actor_id, role) VALUES ($1, $2) RETURNING id`,
			[other_actor.id, ROLE_ADMIN]
		);
		assert.ok(other_admin);
		await tombstone(db, target.account.id);

		// the caller's delete rides along (the Rust twin's caller holds admin in
		// memory only), so the count run before the revokee's row is taken finds no
		// admin, and only the count under it finds the other actor
		const held = create_deferred<void>();
		const release = create_deferred<void>();
		const holder = db.transaction(async (tx) => {
			await tx.query(`UPDATE account SET deleted_at = NULL, deleted_by = NULL WHERE id = $1`, [
				target.account.id
			]);
			await tx.query(`UPDATE account SET deleted_at = NOW() WHERE id = $1`, [caller.account.id]);
			held.resolve();
			await release.promise;
		});
		await Promise.race([held.promise, holder]);

		const revoked = revoke(
			test_app,
			target.actor.id,
			target_admin,
			caller.create_session_headers()
		);
		try {
			await until_lock_waiters(db, 1, "the revoke waits at the caller's row");
		} finally {
			release.resolve();
			await holder.catch(() => {});
			await revoked.catch(() => {});
		}
		await holder;

		const result = await revoked;
		assert.ok(
			result.ok,
			`the other actor's grant keeps the revokee counted: ${JSON.stringify(result)}`
		);
		assert.ok(!(await is_active(db, target_admin)), 'the revoked grant is gone');
		assert.ok(await is_active(db, other_admin.id), "the other actor's grant stands");
	});

	test("a revoke of a tombstoned admin takes the admins' rows before its revokee's", async () => {
		const db = get_db();
		const test_app = await create_app_without_keeper_admin(db, TOMBSTONED_BY_QUERY);
		const caller = await test_app.create_account({ username: 'order_caller', roles: [ROLE_ADMIN] });
		const live = await test_app.create_account({ username: 'order_live', roles: [ROLE_ADMIN] });
		const target = await test_app.create_account({ username: 'order_target', roles: [ROLE_ADMIN] });
		const target_admin = await admin_grant_of(db, target.actor.id);
		await tombstone(db, target.account.id);

		// another admin's row held, as another removal's guard holds it
		const held = create_deferred<number>();
		const release = create_deferred<void>();
		const holder = db.transaction(async (tx) => {
			await tx.query(`SELECT id FROM account WHERE id = $1 FOR NO KEY UPDATE`, [live.account.id]);
			held.resolve(await backend_pid(tx));
			await release.promise;
		});
		const holder_pid = await Promise.race([held.promise, holder.then(() => -1)]);
		assert.ok(holder_pid > 0, 'the holder holds the live admin');

		const revoked = revoke(
			test_app,
			target.actor.id,
			target_admin,
			caller.create_session_headers()
		);
		let free = false;
		try {
			await until_blocked_by(db, holder_pid, "the revoke waits at the admins' rows");
			try {
				await db.transaction(async (probe) => {
					await probe.query(`SELECT id FROM account WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [
						target.account.id
					]);
					free = true;
					throw new Error('probe rollback');
				});
			} catch {
				// the rollback, or the row held
			}
		} finally {
			release.resolve();
			await holder.catch(() => {});
			await revoked.catch(() => {});
		}
		await holder;

		assert.ok(free, "the revoke held the revokee's row while it waited");
		const result = await revoked;
		assert.ok(result.ok, `an active admin remains: ${JSON.stringify(result)}`);
	});
});

// the app runs on a gated wrapper of the database, so the describe's own
// invariant check, over the unwrapped one, also meets the hand tombstones
describe_pg(
	'role_grant_revoke of a tombstoned admin, its caller removed after authorization',
	(get_db) => {
		test('a revoke of a tombstoned admin undeleted as the last admin is refused', async () => {
			const gated = create_gated_db(get_db());
			const db = gated.db;
			const test_app = await create_app_without_keeper_admin(db, TOMBSTONED_BY_QUERY);
			const caller = await test_app.create_account({
				username: 'last_caller',
				roles: [ROLE_ADMIN]
			});
			const target = await test_app.create_account({
				username: 'last_target',
				roles: [ROLE_ADMIN]
			});
			const target_admin = await admin_grant_of(db, target.actor.id);
			await tombstone(db, target.account.id);

			// the revoke is authorized, then held before its transaction begins while
			// the caller's account goes: no admin is counted but the revokee, once
			// undeleted, and the revokee's row is the revoke's only wait
			const held_begin = gated.hold_begin();
			const revoked = revoke(
				test_app,
				target.actor.id,
				target_admin,
				caller.create_session_headers()
			);
			const release = create_deferred<void>();
			let holder: Promise<void> | null = null;
			try {
				await Promise.race([
					held_begin.reached,
					revoked.then((r) => {
						throw new Error(
							`the revoke settled before its transaction began: ${JSON.stringify(r)}`
						);
					})
				]);
				await tombstone(db, caller.account.id);
				const held = create_deferred<void>();
				holder = db.transaction(async (tx) => {
					await tx.query(`UPDATE account SET deleted_at = NULL, deleted_by = NULL WHERE id = $1`, [
						target.account.id
					]);
					held.resolve();
					await release.promise;
				});
				await Promise.race([held.promise, holder]);
				held_begin.release();
				await until_lock_waiters(db, 1, "the revoke waits at its revokee's row");
			} finally {
				held_begin.release();
				release.resolve();
				await holder?.catch(() => {});
				await revoked.catch(() => {});
			}
			await holder;

			const result = await revoked;
			assert.ok(!result.ok, `the revoke went through: ${JSON.stringify(result)}`);
			assert.strictEqual(result.status, 403, JSON.stringify(result));
			assert.deepStrictEqual(result.error.data, { reason: ERROR_CANNOT_REVOKE_LAST_ADMIN });
			assert.ok(await is_active(db, target_admin), "the last admin's grant stands");
			assert.strictEqual(await live_admin_accounts(db), 1, 'an admin is left');
		});
	},
	{ exclude_db_invariants: TOMBSTONED_BY_QUERY }
);
