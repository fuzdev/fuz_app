/**
 * Unit tests for the cross-impl action-manifest diff + format helpers.
 *
 * Covers every `ActionManifestDiff` kind via minimal hand-built manifests —
 * the per-field tests under `auth_field_differs` also act as a coverage check
 * on the `AUTH_SCALAR_FIELDS` / `AUTH_LIST_FIELDS` iteration sets: a member
 * missing from either produces zero diffs and fails the corresponding test.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	assert_action_manifests_equal,
	diff_action_manifests,
	format_action_manifest_diffs
} from '#lib/testing/cross_backend/action_manifest_parity.ts';
import type {
	ActionManifest,
	ActionManifestEntry
} from '#lib/testing/cross_backend/action_manifest.ts';

const entry = (overrides: Partial<ActionManifestEntry> = {}): ActionManifestEntry => ({
	method: 'm',
	input: 'object',
	side_effects: false,
	account: 'required',
	actor: 'none',
	roles: [],
	credential_types: [],
	rate_limit: null,
	id_access: {},
	...overrides
});

const manifest = (...methods: Array<ActionManifestEntry>): ActionManifest => ({ methods });

describe('diff_action_manifests', () => {
	test('empty manifests produce no diff', () => {
		assert.deepStrictEqual(diff_action_manifests(manifest(), manifest()), []);
	});

	test('matching manifests produce no diff', () => {
		const m = manifest(
			entry({ method: 'a', roles: ['admin'] }),
			entry({ method: 'b', side_effects: true, credential_types: ['daemon_token'] })
		);
		assert.deepStrictEqual(diff_action_manifests(m, m), []);
	});

	test('method_only_in (both sides)', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ method: 'only_a' })),
			manifest(entry({ method: 'only_b' }))
		);
		// Methods iterate in sorted order: only_a (a-side) before only_b (b-side).
		assert.deepStrictEqual(diffs, [
			{ kind: 'method_only_in', where: 'a', method: 'only_a' },
			{ kind: 'method_only_in', where: 'b', method: 'only_b' }
		]);
	});

	test('input_differs', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ method: 'm', input: 'void' })),
			manifest(entry({ method: 'm', input: 'object' }))
		);
		assert.deepStrictEqual(diffs, [{ kind: 'input_differs', method: 'm', a: 'void', b: 'object' }]);
	});

	test('side_effects_differ', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ method: 'm', side_effects: false })),
			manifest(entry({ method: 'm', side_effects: true }))
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'side_effects_differ', method: 'm', a: false, b: true }
		]);
	});

	test('rate_limit_differs: a declared class against none', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ method: 'peer_ping', rate_limit: 'ip' })),
			manifest(entry({ method: 'peer_ping', rate_limit: null }))
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'rate_limit_differs', method: 'peer_ping', a: 'ip', b: null }
		]);
	});

	test('rate_limit_differs: two declared classes', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ rate_limit: 'account' })),
			manifest(entry({ rate_limit: 'both' }))
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'rate_limit_differs', method: 'm', a: 'account', b: 'both' }
		]);
	});

	test('an equal rate_limit class produces no diff', () => {
		const m = manifest(entry({ rate_limit: 'ip' }));
		assert.deepStrictEqual(diff_action_manifests(m, m), []);
	});

	test('rate_limit drift is reported alongside the other per-method diffs', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ side_effects: false, rate_limit: null, account: 'required' })),
			manifest(entry({ side_effects: true, rate_limit: 'both', account: 'optional' }))
		);
		assert.deepStrictEqual(diffs.map((d) => d.kind).sort(), [
			'auth_field_differs',
			'rate_limit_differs',
			'side_effects_differ'
		]);
	});

	// Per-field auth diffs — also acts as an exhaustiveness check on
	// AUTH_SCALAR_FIELDS / AUTH_LIST_FIELDS.
	test('auth_field_differs: account', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ account: 'required' })),
			manifest(entry({ account: 'optional' }))
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'auth_field_differs', method: 'm', field: 'account', a: 'required', b: 'optional' }
		]);
	});

	test('auth_field_differs: actor', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ actor: 'none' })),
			manifest(entry({ actor: 'required' }))
		);
		assert.strictEqual(diffs.length, 1);
		assert.strictEqual(diffs[0]?.kind === 'auth_field_differs' && diffs[0].field, 'actor');
	});

	test('auth_field_differs: roles (set membership)', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ roles: ['admin'] })),
			manifest(entry({ roles: ['keeper'] }))
		);
		assert.deepStrictEqual(diffs, [
			{ kind: 'auth_field_differs', method: 'm', field: 'roles', a: ['admin'], b: ['keeper'] }
		]);
	});

	test('auth_field_differs: credential_types', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ credential_types: ['daemon_token'] })),
			manifest(entry({ credential_types: ['session'] }))
		);
		assert.strictEqual(diffs.length, 1);
		assert.strictEqual(
			diffs[0]?.kind === 'auth_field_differs' && diffs[0].field,
			'credential_types'
		);
	});

	test('equal-but-pre-sorted lists produce no diff', () => {
		// build_action_manifest sorts lists, so a matching set compares equal.
		const m = manifest(entry({ roles: ['admin', 'keeper'], credential_types: ['daemon_token'] }));
		assert.deepStrictEqual(diff_action_manifests(m, m), []);
	});

	test('multi-field auth drift on one method emits one diff per field', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ account: 'required', actor: 'none', roles: [] })),
			manifest(entry({ account: 'optional', actor: 'required', roles: ['admin'] }))
		);
		const fields = diffs
			.filter((d) => d.kind === 'auth_field_differs')
			.map((d) => (d.kind === 'auth_field_differs' ? d.field : null));
		// eslint-disable-next-line @typescript-eslint/require-array-sort-compare
		assert.deepStrictEqual(fields.sort(), ['account', 'actor', 'roles']);
	});

	test('diffs emit in sorted-method order', () => {
		const diff_methods = diff_action_manifests(
			manifest(entry({ method: 'zebra' })),
			manifest(entry({ method: 'alpha' }))
		).map((d) => (d.kind === 'method_only_in' ? d.method : ''));
		assert.deepStrictEqual(diff_methods, ['alpha', 'zebra']);
	});
});

describe('id_access_differs', () => {
	test('a missing key, an extra key, or a different token is one diff', () => {
		const a = { cell_id: 'manage', 'principal.actor_id': 'target' };
		for (const b of [
			{ cell_id: 'manage' },
			{ ...a, extra_id: 'view' },
			{ ...a, cell_id: 'view' }
		]) {
			assert.deepStrictEqual(
				diff_action_manifests(
					manifest(entry({ method: 'cell_grant_create', id_access: a })),
					manifest(entry({ method: 'cell_grant_create', id_access: b }))
				),
				[{ kind: 'id_access_differs', method: 'cell_grant_create', a, b }]
			);
		}
	});

	test('key order is no difference', () => {
		assert.deepStrictEqual(
			diff_action_manifests(
				manifest(entry({ id_access: { a_id: 'view', b_id: 'edit' } })),
				manifest(entry({ id_access: { b_id: 'edit', a_id: 'view' } }))
			),
			[]
		);
	});

	test('it follows rate_limit_differs and precedes the auth fields', () => {
		const diffs = diff_action_manifests(
			manifest(entry({ rate_limit: 'ip', id_access: { x_id: 'view' }, account: 'none' })),
			manifest(entry({ rate_limit: null, id_access: {}, account: 'required' }))
		);
		assert.deepStrictEqual(
			diffs.map((d) => d.kind),
			['rate_limit_differs', 'id_access_differs', 'auth_field_differs']
		);
	});
});

describe('format_action_manifest_diffs', () => {
	test('empty diffs render an empty string', () => {
		assert.strictEqual(format_action_manifest_diffs([]), '');
	});

	test('custom labels flow through', () => {
		const rendered = format_action_manifest_diffs(
			[{ kind: 'side_effects_differ', method: 'm', a: false, b: true }],
			{ a: 'ts', b: 'rust' }
		);
		assert.match(rendered, /ts=false/);
		assert.match(rendered, /rust=true/);
	});

	test('input drift renders both sides', () => {
		const rendered = format_action_manifest_diffs(
			[{ kind: 'input_differs', method: 'account_verify', a: 'void', b: 'object' }],
			{ a: 'ts', b: 'rust' }
		);
		assert.match(rendered, /account_verify input differs: ts=void, rust=object/);
	});

	test('rate_limit drift renders both sides, null included', () => {
		const rendered = format_action_manifest_diffs(
			[{ kind: 'rate_limit_differs', method: 'peer/ping', a: 'ip', b: null }],
			{ a: 'ts', b: 'rust' }
		);
		assert.match(rendered, /peer\/ping rate_limit differs/);
		assert.match(rendered, /ts="ip"/);
		assert.match(rendered, /rust=null/);
	});

	test('id_access drift renders each side as JSON with sorted keys', () => {
		const rendered = format_action_manifest_diffs(
			[
				{
					kind: 'id_access_differs',
					method: 'm',
					a: { z_id: 'view', a_id: 'edit' },
					b: {}
				}
			],
			{ a: 'ts', b: 'rust' }
		);
		assert.strictEqual(
			rendered,
			'  m id_access differs: ts={"a_id":"edit","z_id":"view"}, rust={}'
		);
	});

	test('renders a representative drift mix', () => {
		const rendered = format_action_manifest_diffs(
			[
				{ kind: 'method_only_in', where: 'a', method: 'ghost' },
				{
					kind: 'auth_field_differs',
					method: 'cell_create',
					field: 'credential_types',
					a: ['daemon_token'],
					b: []
				}
			],
			{ a: 'ts', b: 'rust' }
		);
		assert.match(rendered, /method ghost only in ts/);
		assert.match(rendered, /cell_create auth\.credential_types differs/);
	});
});

describe('assert_action_manifests_equal', () => {
	test('no-op when manifests match', () => {
		assert.doesNotThrow(() => assert_action_manifests_equal(manifest(entry()), manifest(entry())));
	});

	test('throws on an empty manifest, naming its side, equal or not', () => {
		const labels = { a: 'ts', b: 'rust' };
		assert.throws(
			() => assert_action_manifests_equal(manifest(), manifest(), labels),
			/ts's manifest lists no method/
		);
		assert.throws(
			() => assert_action_manifests_equal(manifest(entry()), manifest(), labels),
			/rust's manifest lists no method/
		);
	});

	test('throws with both labels and the diff count', () => {
		try {
			assert_action_manifests_equal(
				manifest(entry(), entry({ method: 'extra' })),
				manifest(entry()),
				{
					a: 'ts',
					b: 'rust'
				}
			);
			assert.fail('expected throw');
		} catch (err) {
			assert.ok(err instanceof Error);
			assert.match(err.message, /1 diff\(s\) between ts and rust/);
			assert.match(err.message, /method extra only in ts/);
		}
	});
});
