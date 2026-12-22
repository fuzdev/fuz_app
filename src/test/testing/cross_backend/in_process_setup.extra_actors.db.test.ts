/**
 * Coverage for the `extra_actors` fixture knob (in-process leg).
 *
 * `extra_actors` seeds additional actors on the bootstrapped keeper so the
 * multi-actor `acting`-selector branches (`actor_required` + `available[]`)
 * are reachable from tests — account creation otherwise only ever mints one
 * actor, and no production wire path adds a second. The cross-process leg
 * drives the same knob through `_testing_reset`'s `extra_actors` input.
 *
 * @module
 */

import { test, describe, assert } from 'vitest';

import { default_in_process_setup } from '#lib/testing/cross_backend/in_process_setup.ts';
import { create_standard_rpc_actions } from '#lib/auth/standard_rpc_actions.ts';

const session_cookie_name = '__Host-test_extra_actors';
const RPC_PATH = '/api/rpc';

const make_setup = (extra_actors: Array<string>) =>
	default_in_process_setup({
		session_cookie_name,
		create_route_specs: () => [],
		rpc_endpoints: (ctx) => [
			{
				path: RPC_PATH,
				actions: create_standard_rpc_actions(ctx.deps, { login_account_rate_limiter: null })
			}
		],
		extra_actors
	});

describe('extra_actors fixture knob', () => {
	test('seeds the declared keeper actors, distinct from the bootstrap actor', async () => {
		const fixture = await make_setup(['second_actor', 'third_actor'])();
		assert.deepStrictEqual(
			fixture.extra_actors.map((a) => a.name),
			['second_actor', 'third_actor']
		);
		// The keeper now holds 3 distinct actors (1 bootstrap + 2 seeded) — the
		// state the `actor_required` branch needs.
		const ids = new Set([fixture.actor.id, ...fixture.extra_actors.map((a) => a.id)]);
		assert.strictEqual(ids.size, 3, 'keeper should have 3 distinct actor ids');
	});

	test('defaults to empty (single-actor keeper) when undeclared', async () => {
		const fixture = await make_setup([])();
		assert.strictEqual(fixture.extra_actors.length, 0);
	});
});
