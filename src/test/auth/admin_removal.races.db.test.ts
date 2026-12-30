/**
 * The removals of an admin beside each other, and beside another admin's mutation.
 *
 * Two removals of the last two admins, each a self-revoke, a self-delete or a keeper's
 * purge, never both commit: the second waits on the first, then is refused as the last
 * admin's. Every pairing runs with the first removal's account sorting below the second's
 * and above it, since the guard locks in id order.
 *
 * And an admin's mutation of what another admin holds commits beside that admin's delete.
 * It holds the other's account or rows of theirs, and locks its caller's grants at its
 * commit. The last-admin guard locks account rows alone, so while it waits on the mutation
 * it holds nothing the mutation goes on to lock. The caller's account sorts below the
 * other's, so the waiting guard has passed it.
 *
 * Real `pg` only: the in-memory drivers have one connection. The guard's own lock is pinned
 * in `role_grant_queries.admin_count_lock.db.test.ts`. Twin of the Rust `fuz_auth`
 * `tests/admin_removal_races.rs`, whose crate has no cell verbs.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { ERROR_CANNOT_DELETE_LAST_ADMIN } from '#lib/auth/admin_action_specs.ts';
import { ERROR_CANNOT_REVOKE_LAST_ADMIN } from '#lib/auth/role_grant_offer_action_specs.ts';
import { create_role_registry, ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { query_create_role_grant } from '#lib/auth/role_grant_queries.ts';
import { create_standard_rpc_actions } from '#lib/auth/standard_rpc_actions.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { rpc_call } from '#lib/testing/rpc_helpers.ts';
import type { TestAccount } from '#lib/testing/test_app.ts';

import { describe_pg } from '../cell_db_fixture.ts';
import { create_gated_db } from '../gated_db.ts';
import { race, until_lock_waiters } from '../lock_race.ts';
import { create_cell, create_cell_test_app, RPC_PATH } from './cell_test_helpers.ts';
import { assert_ok, error_reason, type RpcAnswer } from './rpc_test_helpers.ts';
import type { Db } from '#lib/db/db.ts';

const RACE_ROLE = 'race_role';
const roles = create_role_registry([{ name: RACE_ROLE, grant_paths: ['admin'] }]);

/** A test app, its keeper, and two other admins, the one with the lower account id first. */
const setup = async (db: Db) => {
	const app = await create_cell_test_app(() => db, {
		roles,
		extra_actions: (ctx) =>
			create_standard_rpc_actions(ctx.deps, {
				login_account_rate_limiter: null,
				roles,
				authorize: () => true
			})
	});
	const one = await app.create_account({ username: 'race_admin_one', roles: [ROLE_ADMIN] });
	const two = await app.create_account({ username: 'race_admin_two', roles: [ROLE_ADMIN] });
	const [lower, higher] = one.account.id < two.account.id ? [one, two] : [two, one];
	const call = (method: string, params: unknown, headers: Record<string, string>) =>
		rpc_call({ app: app.app, path: RPC_PATH, method, params, headers });
	const admin_grant_of = async (actor_id: Uuid): Promise<Uuid> =>
		(
			await db.query<{ id: Uuid }>(`SELECT id FROM role_grant WHERE actor_id = $1 AND role = $2`, [
				actor_id,
				ROLE_ADMIN
			])
		)[0]!.id;
	return { app, lower, higher, call, admin_grant_of };
};
type Setup = Awaited<ReturnType<typeof setup>>;

const REMOVALS = {
	delete: {
		reason: ERROR_CANNOT_DELETE_LAST_ADMIN,
		run: (s: Setup, admin: TestAccount) =>
			s.call('account_delete', {}, admin.create_session_headers())
	},
	revoke: {
		reason: ERROR_CANNOT_REVOKE_LAST_ADMIN,
		run: async (s: Setup, admin: TestAccount) =>
			s.call(
				'role_grant_revoke',
				{ actor_id: admin.actor.id, role_grant_id: await s.admin_grant_of(admin.actor.id) },
				admin.create_session_headers()
			)
	},
	purge: {
		reason: ERROR_CANNOT_DELETE_LAST_ADMIN,
		run: (s: Setup, admin: TestAccount) =>
			rpc_call({
				app: s.app.app,
				path: RPC_PATH,
				method: 'account_purge',
				params: { account_id: admin.account.id, confirm: true },
				headers: s.app.create_daemon_token_headers(),
				suppress_default_origin: true
			})
	}
} as const;
type Removal = keyof typeof REMOVALS;
const removals = Object.keys(REMOVALS) as Array<Removal>;

describe_pg('two removals of the last two admins', (get_db) => {
	for (const first of removals) {
		for (const second of removals) {
			for (const first_is of ['lower', 'higher'] as const) {
				test(`a ${first} of the ${first_is} then a ${second} of the other: the second is refused`, async () => {
					const gated = create_gated_db(get_db());
					const s = await setup(gated.db);
					// the keeper's own admin grant goes, so the two are the last
					await gated.db.query(
						`UPDATE role_grant SET revoked_at = NOW() WHERE actor_id = $1 AND role = $2`,
						[s.app.backend.actor.id, ROLE_ADMIN]
					);
					const [a, b] = first_is === 'lower' ? [s.lower, s.higher] : [s.higher, s.lower];
					const answers = await race(
						gated,
						gated.db,
						() => REMOVALS[first].run(s, a),
						() => REMOVALS[second].run(s, b)
					);
					assert.ok(answers.waited, 'the second waits on the first');
					assert_ok(answers.first, 'the first removal');
					assert.strictEqual(
						error_reason(answers.second),
						REMOVALS[second].reason,
						JSON.stringify(answers.second)
					);
				});
			}
		}
	}
});

/** What `caller` runs against what `other` holds: the method and its params. */
type Mutation = (
	s: Setup,
	db: Db,
	caller: TestAccount,
	other: TestAccount
) => Promise<{ method: string; params: unknown }>;

/** An offer of `RACE_ROLE` from one account to another, its id. */
const offer = async (s: Setup, from: TestAccount, to: TestAccount): Promise<Uuid> => {
	const answer = await s.call(
		'role_grant_offer_create',
		{ to_account_id: to.account.id, role: RACE_ROLE },
		from.create_session_headers()
	);
	assert.ok(answer.ok, `the offer: ${JSON.stringify(answer)}`);
	return (answer.result as { offer: { id: Uuid } }).offer.id;
};

const MUTATIONS: Record<string, Mutation> = {
	'a revoke of their sessions': async (_s, _db, _caller, other) => ({
		method: 'admin_session_revoke_all',
		params: { account_id: other.account.id }
	}),
	'a revoke of their tokens': async (_s, db, _caller, other) => {
		await db.query(
			`INSERT INTO api_token (id, account_id, name, token_hash, scope)
			 VALUES ('tok_race', $1, 'race', repeat('a', 64), '{"version":1,"kind":"full"}'::jsonb)`,
			[other.account.id]
		);
		return { method: 'admin_token_revoke_all', params: { account_id: other.account.id } };
	},
	'a revoke of an app role they hold': async (_s, db, _caller, other) => {
		const grant = await query_create_role_grant(
			{ db },
			{ actor_id: other.actor.id, role: RACE_ROLE, granted_by: null }
		);
		return {
			method: 'role_grant_revoke',
			params: { actor_id: other.actor.id, role_grant_id: grant.id }
		};
	},
	'a retract of an offer to them': async (s, _db, caller, other) => ({
		method: 'role_grant_offer_retract',
		params: { offer_id: await offer(s, caller, other) }
	}),
	'a decline of an offer from them': async (s, _db, caller, other) => ({
		method: 'role_grant_offer_decline',
		params: { offer_id: await offer(s, other, caller) }
	}),
	'a cell grant to them': async (s, _db, caller, other) => {
		const { id } = await create_cell(s.app, {
			kind: 'note',
			data: {},
			headers: caller.create_session_headers()
		});
		return {
			method: 'cell_grant_create',
			params: {
				cell_id: id,
				level: 'viewer',
				principal: { kind: 'actor', actor_id: other.actor.id }
			}
		};
	}
};

describe_pg("an admin's mutation beside another admin's delete", (get_db) => {
	for (const [name, mutation] of Object.entries(MUTATIONS)) {
		test(`${name} and the delete both commit`, async () => {
			const db = get_db();
			const s = await setup(db);
			const { method, params } = await mutation(s, db, s.lower, s.higher);

			// Holding the audit table stops the mutation at its audit row, past its own
			// locks and before its commit, where it locks its caller's grants.
			const locked = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const holder = db.transaction(async (tx) => {
				await tx.query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
				locked.resolve();
				await release.promise;
			});
			await locked.promise;
			const mutated = s.call(method, params, s.lower.create_session_headers());
			let deleted: Promise<RpcAnswer>;
			try {
				await until_lock_waiters(db, 1, 'the mutation waits at its audit row');
				deleted = s.call(
					'account_delete',
					{ account_id: s.higher.account.id },
					s.app.create_session_headers()
				);
				await until_lock_waiters(db, 2, 'the delete waits');
			} finally {
				release.resolve();
				await holder;
			}
			const [mutation_answer, delete_answer] = await Promise.all([mutated, deleted]);
			assert_ok(mutation_answer, 'the mutation');
			assert_ok(delete_answer, 'the delete');
		});
	}
});
