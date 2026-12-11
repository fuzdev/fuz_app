/**
 * The test presence authorizer's rules, row for row the Rust stub's
 * `the_test_presence_authorizer_reads_the_set_id` table, so both spines admit
 * the same sets in the `presence_ws` cross suite.
 *
 * @module
 */

import { assert, test } from 'vitest';

import type { PresenceAccess, PresenceVerdict } from '#lib/actions/presence_actions.ts';
import { test_presence_verdict } from '#lib/testing/cross_backend/test_presence_authorize.ts';

const allow = (scope: string | null, max_present: number | null): PresenceVerdict => {
	const verdict: { allow: true; scope?: string; max_present?: number } = { allow: true };
	if (scope !== null) verdict.scope = scope;
	if (max_present !== null) verdict.max_present = max_present;
	return verdict;
};
const deny: PresenceVerdict = { allow: false };

test('the test presence authorizer reads the set id', () => {
	const rows: Array<[string, PresenceAccess, PresenceVerdict]> = [
		['open:a', 'hold', allow(null, null)],
		['open:', 'watch', allow(null, null)],
		['scoped:g1:a', 'hold', allow('g1', null)],
		['scoped:g1:', 'watch', allow('g1', null)],
		['scoped::a', 'hold', deny],
		['scoped:g1', 'hold', deny],
		['pair:a', 'hold', allow(null, 2)],
		['zero:a', 'hold', allow(null, 0)],
		['watch:a', 'watch', allow(null, null)],
		['watch:a', 'hold', deny],
		['other:a', 'watch', deny],
		['open', 'hold', deny]
	];
	for (const [set_id, access, expected] of rows) {
		assert.deepStrictEqual(test_presence_verdict(set_id, access), expected, `${set_id} ${access}`);
	}
});
