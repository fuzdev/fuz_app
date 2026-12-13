/**
 * `query_count_active_accounts_with_global_role_locked` locks what it
 * counted.
 *
 * A second last-admin guard counting while the first's transaction removes an
 * admin waits for that commit, then counts one — so two removals racing for
 * the last two admins can't both pass. Row-lock serialization needs two
 * concurrent transactions on real `pg` connections (the in-memory drivers run
 * transactions serially), so this runs against `pg_factory` only and skips
 * when `FUZ_TEST_POSTGRES_URL` is unset. Twin of the Rust
 * `the_admin_count_locks_what_it_counted` (`fuz_auth`).
 *
 * @module
 */

import { assert, test } from 'vitest';
import { create_deferred } from '@fuzdev/fuz_util/async.ts';

import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import {
	query_count_active_accounts_with_global_role_locked,
	query_create_role_grant
} from '#lib/auth/role_grant_queries.ts';
import { query_account_soft_delete } from '#lib/auth/account_queries.ts';
import { auth_integration_truncate_tables } from '#lib/testing/db.ts';
import { create_describe_db } from '#lib/testing/describe_db.ts';

import { pg_factory } from '../db_fixture.ts';
import { backend_pid, until_blocked_by_or } from '../lock_race.ts';
import { make_account } from './role_grant_offer_queries.fixtures.ts';

const describe_pg = create_describe_db(pg_factory, auth_integration_truncate_tables);

describe_pg(
	'query_count_active_accounts_with_global_role_locked',
	(get_db) => {
		test('a second count waits on the rows the first locked, then counts one', async () => {
			const db = get_db();
			const one = await make_account(db, 'racing_admin_one');
			const two = await make_account(db, 'racing_admin_two');
			for (const a of [one, two]) {
				await query_create_role_grant(
					{ db },
					{ actor_id: a.actor_id, role: ROLE_ADMIN, granted_by: null }
				);
			}

			const removed = create_deferred<void>();
			const release_first = create_deferred<void>();
			const first_pid = create_deferred<number>();
			const first = db.transaction(async (tx) => {
				first_pid.resolve(await backend_pid(tx));
				assert.strictEqual(
					await query_count_active_accounts_with_global_role_locked({ db: tx }, ROLE_ADMIN),
					2
				);
				assert.ok(await query_account_soft_delete({ db: tx }, two.account_id, null));
				removed.resolve();
				await release_first.promise;
			});
			await removed.promise;

			let second_done = false;
			const second = db
				.transaction((tx) =>
					query_count_active_accounts_with_global_role_locked({ db: tx }, ROLE_ADMIN)
				)
				.finally(() => {
					second_done = true;
				});
			assert.ok(
				await until_blocked_by_or(
					db,
					await first_pid.promise,
					() => second_done,
					'the second count neither waits nor answers'
				),
				'the second count waits on the first transaction'
			);

			release_first.resolve();
			await first;
			assert.strictEqual(await second, 1, 'after the first commits, one admin is left');
		});
	},
	{
		exclude_db_invariants: {
			actor_tombstone_disagrees_with_account:
				'a test tombstones an actor or account by query, without the account delete that tombstones both'
		}
	}
);
