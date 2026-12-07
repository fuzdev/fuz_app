/**
 * A REST mutation reconfirms its role snapshot before it commits — in the
 * route's own transaction, and in one a `transaction: false` route opens
 * itself through `transaction_with_post_commit_rollback`.
 *
 * The request's acting actor's grants are read once, on the pool, before the
 * write's transaction; a revoke of one of them that commits while the route
 * runs must not let the write commit. The pre-commit reconfirm
 * (`confirm_role_grants_active`) locks every grant of the snapshot `FOR SHARE`
 * last before the commit, so it waits on the uncommitted revoke, then finds
 * the grant revoked, rolls back, answers 403 `role_revoked`, and records the
 * one `role_snapshot_refused` audit row on the pool — as it records the same
 * refusal thrown by a handler's own re-read (`role_revoked_refusal`), once.
 * Row-lock contention needs concurrent transactions on real `pg` connections
 * (the in-memory drivers run transactions serially), so this runs against `pg_factory` only
 * and skips when `FUZ_TEST_POSTGRES_URL` is unset. The RPC dispatcher's twin
 * pins are in `src/test/cross_backend/lock_pins.cross.test.ts`.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { create_deferred, wait } from '@fuzdev/fuz_util/async.ts';
import { boolean, object } from '@fuzdev/fuz_schema/schema.ts';

import { create_test_app } from '#lib/testing/test_app.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { auth_integration_truncate_tables } from '#lib/testing/db.ts';
import { create_describe_db } from '#lib/testing/describe_db.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { route_fail, route_ok } from '#lib/http/route_result.ts';
import { transaction_with_post_commit_rollback } from '#lib/http/pending_effects.ts';
import { ActingActor, type Uuid } from '#lib/primitive_schemas.ts';
import { ERROR_ROLE_REVOKED, REST_ROLE_REVOKED } from '#lib/http/error_schemas.ts';
import { role_revoked_refusal } from '#lib/auth/request_context.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import type { RequestEffectsContext } from '#lib/http/pending_effects.ts';
import type { Db } from '#lib/db/db.ts';

import { pg_factory } from '../db_fixture.ts';

const describe_pg = create_describe_db(pg_factory, auth_integration_truncate_tables);

const session_cookie_name = '__Host-test_session';
const PROBE_PATH = '/api/role_snapshot_probe';

/** The probe's write: a row, and its audit success row in the same transaction. */
const write_probe = async (
	ctx: AppServerContext,
	route: RequestEffectsContext,
	id = '1'
): Promise<void> => {
	await route.db.query(`INSERT INTO role_snapshot_probe DEFAULT VALUES`);
	await ctx.deps.audit.emit(route, {
		event_type: 'db_admin_row_delete',
		metadata: { table: 'role_snapshot_probe', pk_column: 'id', id }
	});
};

// the audit rows the probe and the refusal leave, in write order
const audit_rows = async (
	db: Db
): Promise<
	Array<{ event_type: string; outcome: string; account_id: string | null; metadata: unknown }>
> =>
	(
		await db.query<{
			event_type: string;
			outcome: string;
			account_id: string | null;
			metadata: unknown;
		}>(
			`SELECT event_type, outcome, account_id, metadata FROM audit_log
			 WHERE event_type IN ('db_admin_row_delete', 'role_snapshot_refused') ORDER BY seq`
		)
	).map((row) =>
		row.event_type === 'db_admin_row_delete' ? { ...row, account_id: null, metadata: null } : row
	);

const refusal_row = (account_id: string, grant_id: string) => ({
	event_type: 'role_snapshot_refused',
	outcome: 'failure',
	account_id,
	metadata: {
		surface: 'route',
		name: `POST ${PROBE_PATH}`,
		revoked_grant_ids: [grant_id]
	}
});

describe_pg('a REST mutation across a revoke of its role snapshot', (get_db) => {
	for (const transaction of [true, false]) {
		const where = transaction ? 'the route transaction' : 'a transaction the handler opens';
		test(`a write in ${where}, authorized on a grant revoked in flight, is refused 403 and rolls back`, async () => {
			const db = get_db();
			await db.query(`CREATE TABLE IF NOT EXISTS role_snapshot_probe (id serial PRIMARY KEY)`);
			try {
				const test_app = await create_test_app({
					session_cookie_name,
					create_route_specs: (ctx) => [
						define_route({
							method: 'POST',
							path: PROBE_PATH,
							auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
							description: 'Write a probe row',
							input: object({ acting: ActingActor }),
							output: object({ ok: boolean }),
							transaction,
							handler: async (route) => {
								if (transaction) await write_probe(ctx, route);
								else
									await transaction_with_post_commit_rollback(route, (tx) => write_probe(ctx, tx));
								return route_ok({ ok: true });
							}
						})
					],
					db
				});
				const admin = await test_app.create_account({
					username: 'snapshot_admin',
					roles: [ROLE_ADMIN]
				});
				const grant = await db.query_one<{ id: Uuid }>(
					`SELECT id FROM role_grant WHERE actor_id = $1 AND role = $2 AND revoked_at IS NULL`,
					[admin.actor.id, ROLE_ADMIN]
				);
				assert.ok(grant);

				// a revoke as both spines write one, left uncommitted: the revokee's
				// account row, then the grant, stamped with its revoker (the keeper)
				const held = create_deferred<void>();
				const release = create_deferred<void>();
				const revoke = db.transaction(async (tx) => {
					await tx.query(`SELECT id FROM account WHERE id = $1 FOR NO KEY UPDATE`, [
						admin.account.id
					]);
					await tx.query(
						`UPDATE role_grant SET revoked_at = NOW(), revoked_by = $2 WHERE id = $1`,
						[grant.id, test_app.backend.actor.id]
					);
					held.resolve();
					await release.promise;
				});
				await Promise.race([held.promise, revoke]);

				const state = { settled: false };
				const answer = Promise.resolve(
					test_app.app.request(PROBE_PATH, {
						method: 'POST',
						headers: { ...admin.create_session_headers(), 'content-type': 'application/json' },
						body: '{}'
					})
				).finally(() => {
					state.settled = true;
				});
				// commit the revoke once the request waits on a lock or has answered
				try {
					for (let i = 0; !state.settled; i++) {
						const waiting = await db.query_one<{ n: string }>(
							`SELECT count(*) AS n FROM pg_stat_activity
							 WHERE datname = current_database() AND wait_event_type = 'Lock'`
						);
						if (Number(waiting?.n ?? 0) > 0) break;
						assert.isBelow(i, 500, 'the request neither reached a lock nor answered');
						await wait(10);
					}
				} finally {
					release.resolve();
					await revoke.catch(() => {});
				}
				await revoke;

				const res = await answer;
				const body = await res.json();
				assert.strictEqual(res.status, 403, JSON.stringify(body));
				assert.deepStrictEqual(body, { error: ERROR_ROLE_REVOKED });
				const probes = await db.query_one<{ n: string }>(
					`SELECT count(*) AS n FROM role_snapshot_probe`
				);
				assert.strictEqual(Number(probes?.n), 0, 'the write rolled back');
				assert.deepStrictEqual(
					await audit_rows(db),
					[refusal_row(admin.account.id, grant.id)],
					'the success row rolled back; the refusal is recorded once'
				);
			} finally {
				await db.query(`DROP TABLE IF EXISTS role_snapshot_probe`);
			}
		});
	}

	for (const transaction of [true, false]) {
		const where = transaction ? 'the route transaction' : 'a transaction the handler opens';
		test(`a handler's own role_revoked_refusal in ${where} rolls back and is recorded once`, async () => {
			const db = get_db();
			await db.query(`CREATE TABLE IF NOT EXISTS role_snapshot_probe (id serial PRIMARY KEY)`);
			try {
				const test_app = await create_test_app({
					session_cookie_name,
					create_route_specs: (ctx) => [
						define_route({
							method: 'POST',
							path: PROBE_PATH,
							auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
							description: 'Write a probe row, then refuse as a per-site re-read does',
							input: object({ acting: ActingActor }),
							output: object({ ok: boolean }),
							transaction,
							handler: async (route) => {
								const refuse = (): never => {
									throw role_revoked_refusal(route.auth, [route.auth.role_grants[0]!.id]);
								};
								if (transaction) {
									await write_probe(ctx, route);
									refuse();
								}
								await transaction_with_post_commit_rollback(route, async (tx) => {
									await write_probe(ctx, tx);
									refuse();
								});
								return route_ok({ ok: true });
							}
						})
					],
					db
				});
				const admin = await test_app.create_account({
					username: 'snapshot_admin',
					roles: [ROLE_ADMIN]
				});
				const grant = await db.query_one<{ id: Uuid }>(
					`SELECT id FROM role_grant WHERE actor_id = $1 AND role = $2 AND revoked_at IS NULL`,
					[admin.actor.id, ROLE_ADMIN]
				);
				assert.ok(grant);
				const res = await test_app.app.request(PROBE_PATH, {
					method: 'POST',
					headers: { ...admin.create_session_headers(), 'content-type': 'application/json' },
					body: '{}'
				});
				assert.strictEqual(res.status, 403);
				assert.deepStrictEqual(await res.json(), { error: ERROR_ROLE_REVOKED });
				const probes = await db.query_one<{ n: string }>(
					`SELECT count(*) AS n FROM role_snapshot_probe`
				);
				assert.strictEqual(Number(probes?.n), 0, 'the write rolled back');
				assert.deepStrictEqual(
					await audit_rows(db),
					[refusal_row(admin.account.id, grant.id)],
					'the success row rolled back; the refusal is recorded once'
				);
			} finally {
				await db.query(`DROP TABLE IF EXISTS role_snapshot_probe`);
			}
		});
	}

	test('an unbranded 403 role_revoked rolls back and records no refusal', async () => {
		const db = get_db();
		await db.query(`CREATE TABLE IF NOT EXISTS role_snapshot_probe (id serial PRIMARY KEY)`);
		try {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: (ctx) => [
					define_route({
						method: 'POST',
						path: PROBE_PATH,
						auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
						description: "Write a probe row, then answer role_revoked without the refusal's brand",
						input: object({ acting: ActingActor }),
						output: object({ ok: boolean }),
						errors: [REST_ROLE_REVOKED],
						transaction: true,
						handler: async (route) => {
							await write_probe(ctx, route);
							return route_fail(REST_ROLE_REVOKED);
						}
					})
				],
				db
			});
			const admin = await test_app.create_account({
				username: 'snapshot_unbranded',
				roles: [ROLE_ADMIN]
			});
			const res = await test_app.app.request(PROBE_PATH, {
				method: 'POST',
				headers: { ...admin.create_session_headers(), 'content-type': 'application/json' },
				body: '{}'
			});
			assert.strictEqual(res.status, 403);
			assert.deepStrictEqual(await res.json(), { error: ERROR_ROLE_REVOKED });
			// read by brand, never by the reason: no `role_snapshot_refused` row
			assert.deepStrictEqual(await audit_rows(db), [], 'the write rolled back, nothing recorded');
		} finally {
			await db.query(`DROP TABLE IF EXISTS role_snapshot_probe`);
		}
	});

	test('of two transactions a handler opens, a refusal of the second leaves the first and one refusal row', async () => {
		const db = get_db();
		await db.query(`CREATE TABLE IF NOT EXISTS role_snapshot_probe (id serial PRIMARY KEY)`);
		try {
			const first_committed = create_deferred<void>();
			const revoked = create_deferred<void>();
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: (ctx) => [
					define_route({
						method: 'POST',
						path: PROBE_PATH,
						auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
						description: 'Write a probe row in each of two transactions',
						input: object({ acting: ActingActor }),
						output: object({ ok: boolean }),
						transaction: false,
						handler: async (route) => {
							await transaction_with_post_commit_rollback(route, (tx) => write_probe(ctx, tx, '1'));
							first_committed.resolve();
							await revoked.promise;
							await transaction_with_post_commit_rollback(route, (tx) => write_probe(ctx, tx, '2'));
							return route_ok({ ok: true });
						}
					})
				],
				db
			});
			const admin = await test_app.create_account({
				username: 'snapshot_admin',
				roles: [ROLE_ADMIN]
			});
			const answer = Promise.resolve(
				test_app.app.request(PROBE_PATH, {
					method: 'POST',
					headers: { ...admin.create_session_headers(), 'content-type': 'application/json' },
					body: '{}'
				})
			);
			// the revoke commits between the two transactions
			await first_committed.promise;
			await db.query(
				`UPDATE role_grant SET revoked_at = NOW(), revoked_by = $3
				 WHERE actor_id = $1 AND role = $2 AND revoked_at IS NULL`,
				[admin.actor.id, ROLE_ADMIN, test_app.backend.actor.id]
			);
			revoked.resolve();

			const res = await answer;
			assert.strictEqual(res.status, 403);
			assert.deepStrictEqual(await res.json(), { error: ERROR_ROLE_REVOKED });
			const probes = await db.query_one<{ n: string }>(
				`SELECT count(*) AS n FROM role_snapshot_probe`
			);
			assert.strictEqual(Number(probes?.n), 1, 'the first transaction committed');
			const grant = await db.query_one<{ id: Uuid }>(
				`SELECT id FROM role_grant WHERE actor_id = $1 AND role = $2`,
				[admin.actor.id, ROLE_ADMIN]
			);
			assert.ok(grant);
			assert.deepStrictEqual(
				await audit_rows(db),
				[
					{
						event_type: 'db_admin_row_delete',
						outcome: 'success',
						account_id: null,
						metadata: null
					},
					refusal_row(admin.account.id, grant.id)
				],
				"the first transaction's row stands, and the refusal is recorded once"
			);
		} finally {
			await db.query(`DROP TABLE IF EXISTS role_snapshot_probe`);
		}
	});
});
