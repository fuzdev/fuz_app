/**
 * The list-paging census (`list_paging_census.ts`) — its rule over planted
 * method lists, and the spine's own full mount held to `SPINE_LIST_PAGING`.
 * The planted cases and their lines are the Rust `fuz_cell_actions`
 * `list_paging_census` suite's own.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import { build_full_spine_rpc_actions } from '#lib/testing/cross_backend/full_spine_mount.ts';
import {
	assert_list_paging_census,
	check_list_paging_census,
	SPINE_LIST_PAGING
} from '#lib/testing/cross_backend/list_paging_census.ts';
import { create_stub_app_deps } from '#lib/testing/stubs.ts';

/** Every method the spine's full mount serves. */
const spine_methods = (): Array<string> =>
	build_full_spine_rpc_actions(create_stub_app_deps(), {
		login_account_rate_limiter: null,
		daemon_token_state: { current_token: 'stub', keeper_account_id: null }
	}).map((a) => a.spec.method);

describe('the spine mount', () => {
	test('passes the census with the spine table as its own, every entry live', () => {
		assert_list_paging_census(spine_methods(), { table: SPINE_LIST_PAGING, inherited: {} });
	});

	test('passes as a consumer runs it, inheriting the spine table', () => {
		assert_list_paging_census(spine_methods(), { table: {} });
	});
});

describe('the rule', () => {
	test('an undeclared list fails, a non-list method needs nothing, a backdoor is skipped', () => {
		assert.deepStrictEqual(
			check_list_paging_census(['gizmo_list', 'gizmo_get', '_testing_gizmo_list'], { table: {} }),
			[
				'list without a paging entry: gizmo_list — page it with the cursor shape, or name its shape and reason'
			]
		);
	});

	test('every shape but cursor needs a reason', () => {
		assert.deepStrictEqual(
			check_list_paging_census(['a_list', 'b_list', 'c_list'], {
				table: {
					a_list: { shape: 'cursor', tags: ['a_cd'] },
					b_list: { shape: 'offset', reason: '  ' },
					c_list: { shape: 'bounded' }
				},
				inherited: {}
			}),
			[
				'paging entry without a reason: b_list (offset)',
				'paging entry without a reason: c_list (bounded)'
			]
		);
	});

	test('a stale or repeated entry fails; an unmounted inherited one does not', () => {
		assert.deepStrictEqual(
			check_list_paging_census(['gizmo_get', 'invite_list'], {
				table: {
					gizmo_gone_list: { shape: 'cursor', tags: ['gizmo_cd'] },
					gizmo_get: { shape: 'bounded', reason: 'one row' },
					invite_list: { shape: 'cursor', tags: ['invite_cd'] }
				}
			}),
			[
				"paging entry already inherited: invite_list — the spine's table declares it, pass only your own",
				'stale paging entry: gizmo_get — not a list method',
				'stale paging entry: gizmo_gone_list — no such method is mounted'
			]
		);
	});

	test('a cursor entry names its tags, and only a cursor entry does', () => {
		assert.deepStrictEqual(
			check_list_paging_census(['a_list', 'b_list'], {
				table: {
					a_list: { shape: 'cursor' },
					b_list: { shape: 'bounded', reason: 'one row', tags: ['b_cd'] }
				},
				inherited: {}
			}),
			[
				'cursor paging entry without tags: a_list',
				'paging entry with tags but not the cursor shape: b_list (bounded)'
			]
		);
	});

	test('no two lists share a tag, inherited and own together', () => {
		assert.deepStrictEqual(
			check_list_paging_census(['gizmo_list', 'widget_list'], {
				table: {
					gizmo_list: { shape: 'cursor', tags: ['gizmo_cd', 'invite_cd'] },
					widget_list: { shape: 'cursor', tags: ['gizmo_cd'] }
				}
			}),
			[
				"cursor tag shared: gizmo_cd — gizmo_list, widget_list (a list's cursor must be refused by every other)",
				"cursor tag shared: invite_cd — gizmo_list, invite_list (a list's cursor must be refused by every other)"
			]
		);
	});
});
