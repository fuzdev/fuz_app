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
 * with only the builtin roles, which are global-only, passes `scope_kind: null`
 * or a builtin `role`, and they skip.
 *
 * @module
 */

import { describe, assert } from 'vitest';

import {
	ActorSearchOutput,
	actor_search_action_spec
} from '../../auth/actor_search_action_specs.ts';
import { is_builtin_role } from '../../auth/role_schema.ts';
import { test_if } from './capabilities.ts';
import { cross_rpc_call, expect_output } from './cross_rpc.ts';
import type { RpcPathCrossSuiteOptions } from './setup.ts';
import { SPINE_PARTICIPANT_ROLE, SPINE_RPC_PATH } from './spine_surface_constants.ts';

/** The scope the searching account comes to hold. */
const HELD_SCOPE_ID = '77777777-7777-4777-8777-777777777777';

/** A populated scope the searching account never holds. */
const FOREIGN_SCOPE_ID = '88888888-8888-4888-8888-888888888888';

/** Options for the actor-search reach suite. */
export interface ActorSearchCrossTestOptions extends RpcPathCrossSuiteOptions {
	/**
	 * The role granted in a scope — one the backend's registry holds with the
	 * `admin` grant path. Default `SPINE_PARTICIPANT_ROLE`.
	 */
	readonly role?: string;
	/**
	 * A scope kind `role` applies to; `null` skips the suite's cases. Default
	 * `'space'` (the spine participant's), or `null` for a builtin role.
	 */
	readonly scope_kind?: string | null;
}

export const describe_actor_search_cross_tests = (options: ActorSearchCrossTestOptions): void => {
	const { setup_test } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const role = options.role ?? SPINE_PARTICIPANT_ROLE;
	const scope_kind =
		options.scope_kind === undefined
			? is_builtin_role(role)
				? null
				: 'space'
			: options.scope_kind;
	const enabled = scope_kind !== null;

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

	/** A caller and, in each scope, one member; the caller holds nothing yet. */
	const seed = async (fixture: Fixture) => {
		const caller = await fixture.create_account({ username: 'search_caller' });
		const in_held = await fixture.create_account({ username: 'reach_held' });
		const in_foreign = await fixture.create_account({ username: 'reach_foreign' });
		await assign(fixture, in_held.account.id, HELD_SCOPE_ID);
		await assign(fixture, in_foreign.account.id, FOREIGN_SCOPE_ID);
		return { caller, in_held, in_foreign };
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
		test_if(enabled, 'a populated scope the caller does not hold answers []', async () => {
			const fixture = await setup_test();
			const { caller, in_foreign } = await seed(fixture);
			assert.deepStrictEqual(await search(fixture, caller, [FOREIGN_SCOPE_ID]), []);
			assert.deepStrictEqual(await search(fixture, caller, [HELD_SCOPE_ID, FOREIGN_SCOPE_ID]), []);
			assert.deepStrictEqual(await search(fixture, caller), [], 'nothing held is not everyone');
			assert.deepStrictEqual(
				await search(fixture, in_foreign, [FOREIGN_SCOPE_ID]),
				[in_foreign.actor.id],
				'the scope is populated: its own member finds it'
			);
			assert.deepStrictEqual(
				await search(fixture, fixture, [FOREIGN_SCOPE_ID]),
				[in_foreign.actor.id],
				'an admin reaches a scope it holds nothing on'
			);
		});

		test_if(enabled, 'no list is every held scope, an empty one none', async () => {
			const fixture = await setup_test();
			const { caller, in_held, in_foreign } = await seed(fixture);
			await assign(fixture, caller.account.id, HELD_SCOPE_ID);
			assert.deepStrictEqual(await search(fixture, caller), [in_held.actor.id]);
			assert.deepStrictEqual(await search(fixture, caller, []), []);
			// by display name: `reach_foreign`, then `reach_held`
			assert.deepStrictEqual(
				await search(fixture, fixture),
				[in_foreign.actor.id, in_held.actor.id],
				'an admin reaches everyone'
			);
			assert.deepStrictEqual(await search(fixture, fixture, []), [], "an admin's empty list too");
		});

		test_if(enabled, 'a mixed list answers its held part', async () => {
			const fixture = await setup_test();
			const { caller, in_held } = await seed(fixture);
			await assign(fixture, caller.account.id, HELD_SCOPE_ID);
			assert.deepStrictEqual(await search(fixture, caller, [FOREIGN_SCOPE_ID, HELD_SCOPE_ID]), [
				in_held.actor.id
			]);
			assert.deepStrictEqual(await search(fixture, caller, [FOREIGN_SCOPE_ID]), []);
		});

		test_if(enabled, 'a revoked grant lends no reach', async () => {
			const fixture = await setup_test();
			const { caller, in_held } = await seed(fixture);
			const role_grant_id = await assign(fixture, caller.account.id, HELD_SCOPE_ID);
			assert.deepStrictEqual(await search(fixture, caller, [HELD_SCOPE_ID]), [in_held.actor.id]);
			const revoked = await cross_rpc_call(
				fixture.transport,
				rpc_path,
				'role_grant_revoke',
				{ actor_id: caller.actor.id, role_grant_id },
				fixture.create_session_headers()
			);
			assert.ok(revoked.ok, `role_grant_revoke failed: ${JSON.stringify(revoked.error)}`);
			assert.deepStrictEqual(await search(fixture, caller, [HELD_SCOPE_ID]), []);
		});
	});
};
