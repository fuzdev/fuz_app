/**
 * The test presence authorizer's rules, row for row the Rust stub's
 * `the_test_presence_authorizer_reads_the_set_id` table, so both spines admit
 * the same sets in the `presence_ws` cross suite.
 *
 * @module
 */

import { assert, test } from 'vitest';

import type { PresenceAccess, PresenceVerdict } from '#lib/actions/presence_actions.ts';
import {
	test_presence_gates,
	test_presence_verdict
} from '#lib/testing/cross_backend/test_presence_authorize.ts';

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
		['open', 'hold', deny],
		// a gated id is decided by its rest once released
		['gate:g1:open:a', 'hold', allow(null, null)],
		['gate:g1:pair:a', 'hold', allow(null, 2)],
		['gate:g1:scoped:s1:a', 'watch', allow('s1', null)],
		['gate:g1:watch:a', 'hold', deny],
		// a rest gated again, an empty name, or no rest is no gate
		['gate:g1:gate:g2:open:a', 'hold', deny],
		['gate::open:a', 'hold', deny],
		['gate:g1', 'hold', deny],
		['gate:', 'hold', deny]
	];
	for (const [set_id, access, expected] of rows) {
		assert.deepStrictEqual(test_presence_verdict(set_id, access), expected, `${set_id} ${access}`);
	}
});

test('a batch parks on each distinct gate its sets name, in order', () => {
	assert.deepStrictEqual(
		test_presence_gates([
			'open:a',
			'gate:g2:open:b',
			'gate:g1:open:c',
			'gate:g2:pair:d',
			'gate::open:e',
			'gate:g3'
		]),
		['g2', 'g1']
	);
	assert.deepStrictEqual(test_presence_gates(['open:a', 'pair:b']), []);
});
