/**
 * A transactional route's `route_fail` rolls its transaction back: the
 * handler's writes are gone, a post-commit effect it queued never runs, a
 * failure audit row it wrote on the pool stays, and the failure answers as it
 * is, while a `route_ok` commits — the twin of the Rust dispatcher rolling
 * back on a handler's `Err`.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { boolean, object } from '@fuzdev/fuz_schema/schema.ts';

import { create_test_app } from '#lib/testing/test_app.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { route_fail, route_ok } from '#lib/http/route_result.ts';
import { rest_error } from '#lib/http/error_schemas.ts';
import { emit_after_commit } from '#lib/http/pending_effects.ts';

import { describe_db } from '../db_fixture.ts';

const session_cookie_name = '__Host-test_session';
const PROBE_PATH = '/api/route_fail_probe';
const REST_PROBE_REFUSED = rest_error(409, 'probe_refused');

describe_db('a transactional route_fail', (get_db) => {
	test('rolls back the writes before it, and answers its failure', async () => {
		const db = get_db();
		let effects_run = 0;
		await db.query(`CREATE TABLE IF NOT EXISTS route_fail_probe (id serial PRIMARY KEY)`);
		try {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: (ctx) => [
					define_route({
						method: 'POST',
						path: PROBE_PATH,
						auth: { account: 'required', actor: 'none' },
						description: 'Write a probe row, then refuse or succeed',
						input: object({ fail: boolean }),
						output: object({ ok: boolean }),
						errors: [REST_PROBE_REFUSED],
						handler: async (route) => {
							await route.db.query(`INSERT INTO route_fail_probe DEFAULT VALUES`);
							emit_after_commit(route, () => {
								effects_run++;
							});
							if (!route.input.fail) return route_ok({ ok: true });
							await ctx.deps.audit.emit(route, {
								event_type: 'db_admin_row_delete',
								outcome: 'failure',
								metadata: { table: 'route_fail_probe', pk_column: 'id', id: '1' }
							});
							return route_fail(REST_PROBE_REFUSED);
						}
					})
				],
				db
			});
			const post = (fail: boolean) =>
				test_app.app.request(PROBE_PATH, {
					method: 'POST',
					headers: { ...test_app.create_session_headers(), 'content-type': 'application/json' },
					body: JSON.stringify({ fail })
				});
			const probes = async (): Promise<number> =>
				Number(
					(await db.query_one<{ n: string }>(`SELECT count(*) AS n FROM route_fail_probe`))?.n
				);

			const refused = await post(true);
			assert.strictEqual(refused.status, 409);
			assert.deepStrictEqual(await refused.json(), { error: 'probe_refused' });
			assert.strictEqual(await probes(), 0, 'the refusal rolled its write back');
			assert.strictEqual(effects_run, 0, 'its post-commit effect never ran');
			const failures = await db.query<{ outcome: string }>(
				`SELECT outcome FROM audit_log WHERE event_type = 'db_admin_row_delete'`
			);
			assert.deepStrictEqual(
				failures.map((r) => r.outcome),
				['failure'],
				'its failure row, written on the pool, stays'
			);

			const committed = await post(false);
			assert.strictEqual(committed.status, 200);
			assert.strictEqual(await probes(), 1, 'a success commits its write');
			assert.strictEqual(effects_run, 1, 'and runs its post-commit effect');
		} finally {
			await db.query(`DROP TABLE IF EXISTS route_fail_probe`);
		}
	});
});
