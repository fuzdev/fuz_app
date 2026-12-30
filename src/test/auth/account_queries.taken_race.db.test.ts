/**
 * Two accounts created at once with one username or email: the second waits on
 * the first's uncommitted row, then is refused if it commits and created if it
 * rolls back. Twin of the Rust
 * `an_account_waits_on_an_uncommitted_one_with_its_username_or_email`
 * (`fuz_auth/tests/signup.rs`).
 *
 * Real `pg` only: it observes a lock wait between two connections. Skipped when
 * `FUZ_TEST_POSTGRES_URL` is unset.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { AccountTakenError, query_create_account } from '#lib/auth/account_queries.ts';

import { describe_pg } from '../db_fixture.ts';
import { backend_pid, settled_flag, until_blocked_by_or } from '../lock_race.ts';

describe_pg('a username or email two transactions want', (get_db) => {
	for (const [label, first, second] of [
		['username', { username: 'heidi' }, { username: 'heidi' }],
		[
			'email',
			{ username: 'heidi', email: 'dupe@example.com' },
			{ username: 'ivan', email: 'DUPE@example.com' }
		]
	] as const) {
		for (const commits of [true, false]) {
			test(`${label}: the second waits, and is ${commits ? 'refused' : 'created'} when the first ${commits ? 'commits' : 'rolls back'}`, async () => {
				const db = get_db();
				const rollback = new Error('rollback');
				let settled!: Promise<PromiseSettledResult<unknown>>;
				await db
					.transaction(async (tx) => {
						await query_create_account({ db: tx }, { ...first, password_hash: 'hash' });
						const pid = await backend_pid(tx);
						const pending = db.transaction((tx2) =>
							query_create_account({ db: tx2 }, { ...second, password_hash: 'hash2' })
						);
						settled = Promise.allSettled([pending]).then((r) => r[0]);
						const waited = await until_blocked_by_or(
							db,
							pid,
							settled_flag(pending),
							'the second neither waits on the first nor finishes'
						);
						assert.ok(waited, 'the second waits on the first');
						if (!commits) throw rollback;
					})
					.catch((err: unknown) => {
						if (err !== rollback) throw err;
					});
				const result = await settled;
				if (commits) {
					assert.ok(result.status === 'rejected');
					assert.instanceOf(result.reason, AccountTakenError);
				} else {
					assert.strictEqual(result.status, 'fulfilled');
				}
				const rows = await db.query('SELECT id FROM account');
				assert.strictEqual(rows.length, 1);
			});
		}
	}
});
