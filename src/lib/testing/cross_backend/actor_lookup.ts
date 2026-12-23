import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for `actor_lookup`, the opt-in batched id → label
 * resolver.
 *
 * Its single-request refusals (the anonymous 401, the empty-`ids` 400) are
 * conformance-table rows. The cases here name the fixture's own actors, which
 * a row can't:
 *
 * - a resolved row carries the actor's `id` and `username`, and no account id,
 *   email, timestamp or role
 * - a soft-deleted account's actor doesn't resolve, beside a live one that does
 *
 * No case is capability-gated, though the second needs `account_delete`.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { actor_lookup_action_spec } from '../../auth/actor_lookup_action_specs.ts';
import type { RpcPathCrossSuiteOptions } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';

export type ActorLookupCrossTestOptions = RpcPathCrossSuiteOptions;

/** Keys that must never appear on an `actor_lookup` result row. */
const forbidden_row_keys = ['account_id', 'email', 'created_at', 'updated_at', 'role'] as const;

const lookup_envelope = (ids: ReadonlyArray<string>, id: string): string =>
	JSON.stringify({ jsonrpc: '2.0', method: actor_lookup_action_spec.method, params: { ids }, id });

export const describe_actor_lookup_cross_tests = (options: ActorLookupCrossTestOptions): void => {
	const { setup_test } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	describe('actor_lookup parity', () => {
		test('keeper resolves own actor → 200 with id + username, no control fields', async () => {
			const fixture = await setup_test();
			const res = await fixture.transport(rpc_path, {
				method: 'POST',
				headers: { ...fixture.create_session_headers(), 'content-type': 'application/json' },
				body: lookup_envelope([fixture.actor.id], 'keeper-lookup')
			});
			assert.strictEqual(res.status, 200, 'authenticated actor_lookup must succeed');
			const body = (await res.json()) as { result?: { actors?: Array<Record<string, unknown>> } };
			const actors = body.result?.actors;
			assert(Array.isArray(actors), 'response carries an actors array');
			assert.strictEqual(actors.length, 1, 'the keeper actor resolves to exactly one row');
			const row = actors[0];
			assert(row !== undefined, 'the resolved row is present');
			assert.strictEqual(row.id, fixture.actor.id, 'resolved row id matches the requested actor');
			assert.strictEqual(
				row.username,
				fixture.account.username,
				'resolved row carries the keeper username'
			);
			for (const key of forbidden_row_keys) {
				assert(!(key in row), `actor_lookup row must not leak '${key}'`);
			}
		});

		test("a soft-deleted account's actor no longer resolves", async () => {
			const fixture = await setup_test();
			const gone = await fixture.create_account({ username: 'lookup_soft_deleted' });
			const live = await fixture.create_account({ username: 'lookup_live' });
			const deleted = await fixture.transport(rpc_path, {
				method: 'POST',
				headers: { ...fixture.create_session_headers(), 'content-type': 'application/json' },
				body: JSON.stringify({
					jsonrpc: '2.0',
					method: 'account_delete',
					params: { account_id: gone.account.id },
					id: 'delete'
				})
			});
			assert.strictEqual(deleted.status, 200, 'the admin deletes the account');
			await deleted.text();
			const res = await fixture.transport(rpc_path, {
				method: 'POST',
				headers: { ...fixture.create_session_headers(), 'content-type': 'application/json' },
				body: lookup_envelope([gone.actor.id, live.actor.id], 'tombstone-lookup')
			});
			assert.strictEqual(res.status, 200);
			const body = (await res.json()) as { result?: { actors?: Array<{ id: string }> } };
			assert.deepStrictEqual(
				body.result?.actors?.map((a) => a.id),
				[live.actor.id],
				'the tombstoned actor drops out, the live one resolves'
			);
		});
	});
};
