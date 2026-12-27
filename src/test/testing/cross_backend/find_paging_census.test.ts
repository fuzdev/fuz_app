/**
 * The find-paging census (`find_paging_census.ts`) — its rule over planted
 * method lists, and the spine's own full mount held to `SPINE_FIND_PAGING`.
 * The planted cases and their lines are the Rust `fuz_cell_actions`
 * `find_paging_census` suite's own.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { build_full_spine_rpc_actions } from '#lib/testing/cross_backend/full_spine_mount.ts';
import {
	assert_find_paging_census,
	check_find_paging_census,
	find_paging_census_covers,
	SPINE_FIND_PAGING
} from '#lib/testing/cross_backend/find_paging_census.ts';
import { create_stub_app_deps } from '#lib/testing/stubs.ts';

/** Every method the spine's full mount serves. */
const spine_methods = (): Array<string> =>
	build_full_spine_rpc_actions(create_stub_app_deps(), {
		login_account_rate_limiter: null,
		daemon_token_state: { current_token: 'stub', keeper_account_id: null }
	}).map((a) => a.spec.method);

describe('the spine mount', () => {
	test('passes the census with the spine table as its own, every entry live', () => {
		assert_find_paging_census(spine_methods(), { table: SPINE_FIND_PAGING, inherited: {} });
	});

	test('passes as a consumer runs it, inheriting the spine table', () => {
		assert_find_paging_census(spine_methods(), { table: {} });
	});

	test('the spine lists that a name does not mark as finds are declared', () => {
		const declared = Object.entries(SPINE_FIND_PAGING)
			.filter(([method]) => !find_paging_census_covers(method))
			.map(([method, entry]) => [method, entry.shape]);
		assert.deepStrictEqual(declared, [
			['actor_search', 'capped'],
			['audit_log_role_grant_history', 'offset'],
			['role_grant_offer_history', 'offset']
		]);
	});
});

describe('the rule', () => {
	test('an undeclared find fails, a non-find method needs nothing, a backdoor is skipped', () => {
		assert.deepStrictEqual(
			check_find_paging_census(['gizmo_find', 'gizmo_get', '_testing_gizmo_find'], { table: {} }),
			[
				'find without a paging entry: gizmo_find — page it with the cursor shape, or name its shape and reason'
			]
		);
	});

	test('every shape but cursor needs a reason', () => {
		assert.deepStrictEqual(
			check_find_paging_census(['a_find', 'b_find', 'c_find'], {
				table: {
					a_find: { shape: 'cursor', tags: ['a_cd'] },
					b_find: { shape: 'offset', reason: '  ' },
					c_find: { shape: 'bounded' }
				},
				inherited: {}
			}),
			[
				'paging entry without a reason: b_find (offset)',
				'paging entry without a reason: c_find (bounded)'
			]
		);
	});

	test('an own entry may name a list whose name is not a find', () => {
		assert.deepStrictEqual(
			check_find_paging_census(['gizmo_history'], {
				table: { gizmo_history: { shape: 'offset', reason: 'limit and offset' } }
			}),
			[]
		);
	});

	test('a stale or repeated entry fails; an unmounted inherited one does not', () => {
		assert.deepStrictEqual(
			check_find_paging_census(['invite_find'], {
				table: {
					gizmo_gone_find: { shape: 'cursor', tags: ['gizmo_cd'] },
					gizmo_history: { shape: 'offset', reason: 'limit and offset' },
					invite_find: { shape: 'cursor', tags: ['invite_cd'] }
				}
			}),
			[
				"paging entry already inherited: invite_find — the spine's table declares it, pass only your own",
				'stale paging entry: gizmo_gone_find — no such method is mounted',
				'stale paging entry: gizmo_history — no such method is mounted'
			]
		);
	});

	test('a cursor entry names its tags, and only a cursor entry does', () => {
		assert.deepStrictEqual(
			check_find_paging_census(['a_find', 'b_find'], {
				table: {
					a_find: { shape: 'cursor' },
					b_find: { shape: 'bounded', reason: 'one row', tags: ['b_cd'] }
				},
				inherited: {}
			}),
			[
				'cursor paging entry without tags: a_find',
				'paging entry with tags but not the cursor shape: b_find (bounded)'
			]
		);
	});

	test('no two finds share a tag, inherited and own together', () => {
		assert.deepStrictEqual(
			check_find_paging_census(['gizmo_find', 'widget_find'], {
				table: {
					gizmo_find: { shape: 'cursor', tags: ['gizmo_cd', 'invite_cd'] },
					widget_find: { shape: 'cursor', tags: ['gizmo_cd'] }
				}
			}),
			[
				"cursor tag shared: gizmo_cd — gizmo_find, widget_find (a find's cursor must be refused by every other)",
				"cursor tag shared: invite_cd — gizmo_find, invite_find (a find's cursor must be refused by every other)"
			]
		);
	});
});
