/**
 * `query_count_active_accounts_with_global_role_locked` counts what stands
 * once it holds its locks.
 *
 * A second last-admin guard counting while the first's transaction removes an
 * admin waits for that commit, then counts one — so two removals racing for
 * the last two admins can't both pass. The removal is a soft delete, which
 * writes the account row the count waits on, and a revoke, which writes only
 * the grant: a count returned by the statement that waited would still hold
 * the revoked grant. Row-lock serialization needs two
 * concurrent transactions on real `pg` connections (the in-memory drivers run
 * transactions serially), so this runs against the pg leg only (`create_describe_postgres_only`) and skips
 * when `FUZ_TEST_POSTGRES_URL` is unset. Twin of the Rust
 * `the_admin_count_counts_what_stands_under_its_locks` (`fuz_auth`).
 *
 * @module
 */

import { assert, test } from 'vitest';

import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import {
	query_count_active_accounts_with_global_role_locked,
	query_create_role_grant
} from '#lib/auth/role_grant_queries.ts';
import { query_account_soft_delete } from '#lib/auth/account_queries.ts';
import { query_revoke_role_grant } from '#lib/auth/role_grant_offer_queries.ts';

import { describe_pg } from '../db_fixture.ts';
import { backend_pid, until_blocked_by_or } from '../lock_race.ts';
import { offer_grantor_check_refuse_all } from './offer_grantor_check_helpers.ts';
import { make_account } from './role_grant_offer_queries.fixtures.ts';

describe_pg(
	'query_count_active_accounts_with_global_role_locked',
	(get_db) => {
		for (const removal of ['soft delete', 'revoke'] as const) {
			test(`a second count waits on the first's ${removal}, then counts one`, async () => {
				const db = get_db();
				const one = await make_account(db, 'racing_admin_one');
				const two = await make_account(db, 'racing_admin_two');
				await query_create_role_grant(
					{ db },
					{ actor_id: one.actor_id, role: ROLE_ADMIN, granted_by: null }
				);
				const grant = await query_create_role_grant(
					{ db },
					{ actor_id: two.actor_id, role: ROLE_ADMIN, granted_by: null }
				);

				const removed = Promise.withResolvers<void>();
				const release_first = Promise.withResolvers<void>();
				const first_pid = Promise.withResolvers<number>();
				const first = db.transaction(async (tx) => {
					first_pid.resolve(await backend_pid(tx));
					assert.strictEqual(
						await query_count_active_accounts_with_global_role_locked({ db: tx }, ROLE_ADMIN),
						2
					);
					if (removal === 'soft delete') {
						assert.ok(await query_account_soft_delete({ db: tx }, two.account_id, null));
					} else {
						assert.ok(
							await query_revoke_role_grant(
								{ db: tx },
								offer_grantor_check_refuse_all,
								grant.id,
								two.actor_id,
								null
							)
						);
					}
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
		}
	},
	{
		exclude_db_invariants: {
			actor_tombstone_disagrees_with_account:
				'a test tombstones an actor or account by query, without the account delete that tombstones both'
		}
	}
);
