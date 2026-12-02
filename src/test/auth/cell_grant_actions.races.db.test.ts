/**
 * A `cell_grant_create` to an actor across a delete of the actor's account,
 * real `pg` only (`FUZ_TEST_POSTGRES_URL`): the in-memory drivers have one
 * connection, so the second transaction would queue behind the held one
 * whatever it locks.
 *
 * The grant takes its grantee's account row `FOR SHARE`
 * (`query_account_lock_live_parties`) after the manage gate and holds it to
 * its commit, and a delete writes the account row first, so the two are
 * ordered: a grant waits on an uncommitted delete and is then refused 404
 * `actor not found`, writing nothing, and a delete waits on an uncommitted
 * grant. The delete is played as its statements run — the account row's lock,
 * its tombstone, then its actors' — in a transaction held at its commit.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';

import { cell_grant_create_action_spec } from '#lib/auth/cell_grant_action_specs.ts';
import {
	query_account_lock_live,
	query_account_soft_delete,
	query_actor_soft_delete
} from '#lib/auth/account_queries.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { auth_integration_truncate_tables } from '#lib/testing/db.ts';
import { create_describe_db } from '#lib/testing/describe_db.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';
import { CELL_DROP_TABLES } from '#lib/db/cell_ddl.ts';
import { FACT_DROP_TABLES } from '#lib/db/fact_ddl.ts';

import { create_cell_test_app, create_cell, call } from './cell_test_helpers.ts';
import { pg_factory } from '../cell_db_fixture.ts';
import { create_gated_db, type GatedDb } from '../gated_db.ts';

/** How long a blocked request is given to show it is blocked. */
const HOLD_MS = 300;

const describe_pg = create_describe_db(pg_factory, [
	...CELL_DROP_TABLES,
	...FACT_DROP_TABLES,
	...auth_integration_truncate_tables
]);

/**
 * Wait until `blocked` has opened its own transaction and is still unsettled
 * after `HOLD_MS`, then release the held commit.
 */
const assert_waits_on_held_commit = async (
	gated: GatedDb,
	held: { release: () => void },
	blocked: Promise<unknown>
): Promise<void> => {
	let settled = false;
	const settle = () => {
		settled = true;
	};
	blocked.then(settle, settle);
	try {
		const deadline = Date.now() + 2000;
		while (gated.open_transactions() < 2) {
			assert.ok(!settled, 'settled without opening its transaction');
			assert.ok(Date.now() < deadline, 'opened no transaction within 2s');
			await wait(5);
		}
		await wait(HOLD_MS);
		assert.ok(!settled, 'waits on the held transaction');
	} finally {
		// released on a failure too, so no later test waits on its row lock
		held.release();
	}
};

describe_pg(
	'a cell grant in flight across a delete of its grantee: the locks serialize',
	(get_db) => {
		const setup = async (gated: GatedDb) => {
			const app = await create_cell_test_app(() => gated.db);
			const owner = await app.create_account({ username: 'race_owner' });
			// no session, so its delete leaves no credential to revoke
			const grantee = await create_test_account_with_actor(gated.db, { username: 'race_grantee' });
			const { id } = await create_cell(app, {
				kind: 'note',
				data: {},
				headers: owner.create_session_headers()
			});
			const grant = () =>
				call(
					app,
					cell_grant_create_action_spec,
					{
						cell_id: id,
						level: 'viewer',
						principal: { kind: 'actor', actor_id: grantee.actor.id }
					},
					owner.create_session_headers()
				);
			const del = () =>
				gated.db.transaction(async (tx) => {
					assert.ok(await query_account_lock_live({ db: tx }, grantee.account.id));
					assert.ok(await query_account_soft_delete({ db: tx }, grantee.account.id, null));
					assert.ok(await query_actor_soft_delete({ db: tx }, grantee.actor.id, null));
				});
			const grants = async (): Promise<number> =>
				(
					await gated.db.query<{ n: number }>(
						'SELECT count(*)::int AS n FROM cell_grant WHERE actor_id = $1',
						[grantee.actor.id]
					)
				)[0]!.n;
			return { app, grant, del, grants };
		};

		test('a grant waits on an uncommitted delete of its grantee, then is refused', async () => {
			const gated = create_gated_db(get_db());
			const s = await setup(gated);
			try {
				const held = gated.hold_commit();
				const deleted = s.del();
				await held.reached;
				const granted = s.grant();
				await assert_waits_on_held_commit(gated, held, granted);
				await deleted;
				const answer = await granted;
				assert.ok(!answer.ok, 'the grant waited and met the tombstone');
				assert.strictEqual(answer.status, 404);
				assert.deepStrictEqual(answer.error, {
					code: JSONRPC_ERROR_CODES.not_found,
					message: 'actor not found',
					data: undefined
				});
				assert.strictEqual(await s.grants(), 0, 'no grant row');
			} finally {
				await s.app.cleanup();
			}
		});

		test('a delete waits on an uncommitted grant to its account', async () => {
			const gated = create_gated_db(get_db());
			const s = await setup(gated);
			try {
				const held = gated.hold_commit();
				const granted = s.grant();
				await held.reached;
				const deleted = s.del();
				await assert_waits_on_held_commit(gated, held, deleted);
				const answer = await granted;
				assert.ok(answer.ok, JSON.stringify(answer));
				await deleted;
				assert.strictEqual(await s.grants(), 1, 'the grant committed before the delete');
			} finally {
				await s.app.cleanup();
			}
		});
	}
);
