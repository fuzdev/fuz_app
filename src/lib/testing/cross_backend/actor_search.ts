import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for `actor_search`'s reach.
 *
 * A non-admin reaches only the scopes its account holds an active role_grant
 * on. A conformance row can't pin that: it needs a *populated* scope
 * the caller doesn't hold, since an empty one answers `[]` with or without the
 * check. Every grant here goes through `role_grant_assign` and
 * `role_grant_revoke`. The suite asserts every spine agrees on:
 *
 * - **a foreign scope answers `[]`** — alone, beside its own members' control
 *   (a member searching it finds them), and for an admin its members.
 * - **no list is every held scope** (everyone, for an admin) — and an empty one
 *   is none, for an admin too.
 * - **a mixed list answers its held part** — the foreign scope dropped, never
 *   refusing the call.
 * - **a revoked grant lends no reach** — the same call answering before the
 *   revoke and `[]` after.
 *
 * The single-request reach rows and the input bounds are table rows
 * (`conformance_actor_cases.ts`). In-process leg:
 * `auth/actor_search_parity.db.test.ts`.
 *
 * The cases need a role grantable in a scope (`role`, `scope_kind`); a backend
 * with only the builtin roles, which are global-only, passes a builtin `role`,
 * and they skip, the suite declaring the skips itself; `scope_kind: null`
 * skips them as the backend's own choice, owed a declaration. The held and foreign scopes are made by
 * `create_scope` (a `space` cell each, by default); given `scope_world` (`describe_spine_cross_suites` passes the
 * world of a backend's own `actor_search` id seeder, one replacing the
 * spine's), each test seeds two worlds and uses their `rows.scope_id`, so a
 * backend whose authorizer admits a grant only in a real scope (a classroom)
 * runs the cases.
 *
 * @module
 */

import { describe, assert } from 'vitest';

import {
	ActorSearchOutput,
	actor_search_action_spec
} from '../../auth/actor_search_action_specs.ts';
import type { RoleRegistry } from '../../auth/role_schema.ts';
import { test_if } from './capabilities.ts';
import { cross_rpc_call, expect_output } from './cross_rpc.ts';
import type { IdSeededWorld } from './id_seeding.ts';
import type { RpcPathCrossSuiteOptions, TestFixture } from './setup.ts';
import {
	SPINE_PARTICIPANT_ROLE,
	SPINE_RPC_PATH,
	SPINE_SCOPE_KIND
} from './spine_surface_constants.ts';
import {
	create_spine_space_scope,
	to_global_only_role_reason,
	type CreateTestScope
} from './test_scope.ts';

/** Options for the actor-search reach suite. */
export interface ActorSearchCrossTestOptions extends RpcPathCrossSuiteOptions {
	/**
	 * The role granted in a scope — one the backend's registry holds with the
	 * `admin` grant path. Default `SPINE_PARTICIPANT_ROLE`.
	 */
	readonly role?: string;
	/**
	 * A scope kind `role` applies to; `null` skips the suite's cases. Default
	 * `'space'` (the spine participant's), or `null` for a role that applies at
	 * the global scope only — a builtin, or one `roles` holds with no
	 * applicable scope kind — whose skips the suite declares itself
	 * (`to_global_only_role_reason`).
	 */
	readonly scope_kind?: string | null;
	/** The backend's role registry, which says whether `role` applies at the global scope only. */
	readonly roles?: RoleRegistry;
	/**
	 * Seeds a world whose `rows.scope_id` is a real scope of `scope_kind`;
	 * given, each test takes its held and foreign scopes from two worlds
	 * instead of the fixed ids. Its accounts' usernames must not start with
	 * `reach_`, the prefix the cases search by.
	 */
	readonly scope_world?: (fixture: TestFixture) => Promise<IdSeededWorld>;
	/**
	 * Makes a live scope of `scope_kind` when no `scope_world` is given — the
	 * grant verbs refuse a scope that doesn't exist. Default
	 * `create_spine_space_scope` (a `space` cell, the spine's scope kind).
	 */
	readonly create_scope?: CreateTestScope;
}

export const describe_actor_search_cross_tests = (options: ActorSearchCrossTestOptions): void => {
	const { setup_test, scope_world } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const role = options.role ?? SPINE_PARTICIPANT_ROLE;
	const create_scope = options.create_scope ?? create_spine_space_scope(rpc_path);
	// a global-only role skips the cases, a skip the suite declares itself,
	// since the backend said it by its role and registry
	const global_only_reason =
		options.scope_kind === undefined ? to_global_only_role_reason(role, options.roles) : null;
	const scope_kind =
		options.scope_kind === undefined
			? global_only_reason === null
				? SPINE_SCOPE_KIND
				: null
			: options.scope_kind;
	const enabled = scope_kind !== null;
	const suite_reason = global_only_reason ?? undefined;

	type Fixture = Awaited<ReturnType<typeof setup_test>>;
	interface Caller {
		create_session_headers: () => Record<string, string>;
	}

	const assign = async (
		fixture: Fixture,
		account_id: string,
		scope_id: string
	): Promise<string> => {
		const assigned = await cross_rpc_call(
			fixture.transport,
			rpc_path,
			'role_grant_assign',
			{ to_account_id: account_id, role, scope_kind, scope_id },
			fixture.create_session_headers()
		);
		assert.ok(assigned.ok, `role_grant_assign failed: ${JSON.stringify(assigned.error)}`);
		return (assigned.result as { role_grant_id: string }).role_grant_id;
	};

	const to_scope = async (fixture: Fixture): Promise<string> => {
		if (scope_world === undefined) return create_scope(fixture);
		const { rows } = await scope_world(fixture);
		const scope_id = rows.scope_id;
		assert.ok(scope_id, 'actor_search reach: the scope world names no rows.scope_id');
		return scope_id;
	};

	/** A caller and, in each scope, one member; the caller holds nothing yet. */
	const seed = async (fixture: Fixture) => {
		const held = await to_scope(fixture);
		const foreign = await to_scope(fixture);
		const caller = await fixture.create_account({ username: 'search_caller' });
		const in_held = await fixture.create_account({ username: 'reach_held' });
		const in_foreign = await fixture.create_account({ username: 'reach_foreign' });
		await assign(fixture, in_held.account.id, held);
		await assign(fixture, in_foreign.account.id, foreign);
		return { caller, in_held, in_foreign, held, foreign };
	};

	const search = async (
		fixture: Fixture,
		caller: Caller,
		scope_ids?: ReadonlyArray<string>
	): Promise<Array<string>> =>
		expect_output(
			await cross_rpc_call(
				fixture.transport,
				rpc_path,
				actor_search_action_spec.method,
				{ query: 'reach_', ...(scope_ids && { scope_ids }) },
				caller.create_session_headers()
			),
			ActorSearchOutput
		).actors.map((a) => a.id);

	describe('actor_search reach parity', () => {
		test_if(
			enabled,
			'a populated scope the caller does not hold answers []',
			async () => {
				const fixture = await setup_test();
				const { caller, in_foreign, held, foreign } = await seed(fixture);
				assert.deepStrictEqual(await search(fixture, caller, [foreign]), []);
				assert.deepStrictEqual(await search(fixture, caller, [held, foreign]), []);
				assert.deepStrictEqual(await search(fixture, caller), [], 'nothing held is not everyone');
				assert.deepStrictEqual(
					await search(fixture, in_foreign, [foreign]),
					[in_foreign.actor.id],
					'the scope is populated: its own member finds it'
				);
				assert.deepStrictEqual(
					await search(fixture, fixture, [foreign]),
					[in_foreign.actor.id],
					'an admin reaches a scope it holds nothing on'
				);
			},
			suite_reason
		);

		test_if(
			enabled,
			'no list is every held scope, an empty one none',
			async () => {
				const fixture = await setup_test();
				const { caller, in_held, in_foreign, held } = await seed(fixture);
				await assign(fixture, caller.account.id, held);
				assert.deepStrictEqual(await search(fixture, caller), [in_held.actor.id]);
				assert.deepStrictEqual(await search(fixture, caller, []), []);
				// by display name: `reach_foreign`, then `reach_held`
				assert.deepStrictEqual(
					await search(fixture, fixture),
					[in_foreign.actor.id, in_held.actor.id],
					'an admin reaches everyone'
				);
				assert.deepStrictEqual(await search(fixture, fixture, []), [], "an admin's empty list too");
			},
			suite_reason
		);

		test_if(
			enabled,
			'a mixed list answers its held part',
			async () => {
				const fixture = await setup_test();
				const { caller, in_held, held, foreign } = await seed(fixture);
				await assign(fixture, caller.account.id, held);
				assert.deepStrictEqual(await search(fixture, caller, [foreign, held]), [in_held.actor.id]);
				assert.deepStrictEqual(await search(fixture, caller, [foreign]), []);
			},
			suite_reason
		);

		test_if(
			enabled,
			'a revoked grant lends no reach',
			async () => {
				const fixture = await setup_test();
				const { caller, in_held, held } = await seed(fixture);
				const role_grant_id = await assign(fixture, caller.account.id, held);
				assert.deepStrictEqual(await search(fixture, caller, [held]), [in_held.actor.id]);
				const revoked = await cross_rpc_call(
					fixture.transport,
					rpc_path,
					'role_grant_revoke',
					{ actor_id: caller.actor.id, role_grant_id },
					fixture.create_session_headers()
				);
				assert.ok(revoked.ok, `role_grant_revoke failed: ${JSON.stringify(revoked.error)}`);
				assert.deepStrictEqual(await search(fixture, caller, [held]), []);
			},
			suite_reason
		);
	});
};
