/**
 * The rate census (`rate_limit_census.ts`) — its rule over planted manifests,
 * and the spine's own full mount held to `SPINE_RATE_LIMIT_EXEMPTIONS`
 * in-process, as the cross-process census holds a spawned backend.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import type {
	ActionManifest,
	ActionManifestEntry
} from '#lib/testing/cross_backend/action_manifest.ts';
import { build_full_spine_rpc_actions } from '#lib/testing/cross_backend/full_spine_mount.ts';
import {
	assert_rate_limit_census,
	check_rate_limit_census,
	RATE_LIMIT_CENSUS_SKIPPED_PREFIX,
	SPINE_RATE_LIMIT_EXEMPTIONS
} from '#lib/testing/cross_backend/rate_limit_census.ts';
import { create_stub_app_deps } from '#lib/testing/stubs.ts';
import { all_standard_action_specs } from '#lib/auth/standard_action_specs.ts';
import { all_cell_action_specs } from '#lib/auth/cell_action_specs.ts';
import { all_cell_audit_action_specs } from '#lib/auth/cell_audit_action_specs.ts';
import { all_cell_field_action_specs } from '#lib/auth/cell_field_action_specs.ts';
import { all_cell_grant_action_specs } from '#lib/auth/cell_grant_action_specs.ts';
import { all_cell_member_action_specs } from '#lib/auth/cell_member_action_specs.ts';
import { all_actor_lookup_action_specs } from '#lib/auth/actor_lookup_action_specs.ts';
import { all_actor_search_action_specs } from '#lib/auth/actor_search_action_specs.ts';
import { all_self_service_role_action_specs } from '#lib/auth/self_service_role_action_specs.ts';
import { all_room_action_specs } from '#lib/actions/room_action_specs.ts';
import { all_presence_action_specs } from '#lib/actions/presence_action_specs.ts';

/** The live manifest of the spine's full mount, as `_testing_action_manifest` answers it. */
const spine_manifest = async (): Promise<ActionManifest> => {
	const actions = build_full_spine_rpc_actions(create_stub_app_deps(), {
		login_account_rate_limiter: null,
		daemon_token_state: {
			current_token: 'stub',
			keeper_account_id: null
		}
	});
	const manifest_action = actions.find((a) => a.spec.method === '_testing_action_manifest')!;
	return (await manifest_action.handler(undefined, {} as never)) as ActionManifest;
};

const entry = (
	overrides: Partial<ActionManifestEntry> & { method: string }
): ActionManifestEntry => ({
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

describe('the spine mount', () => {
	test('passes the census with the spine table as its own, every entry live', async () => {
		// the spine table passed as the backend's own: an entry naming no mounted
		// method is stale here, where a consumer inherits it loosely
		assert_rate_limit_census(await spine_manifest(), {
			exemptions: SPINE_RATE_LIMIT_EXEMPTIONS,
			inherited_exemptions: {}
		});
	});

	test('passes as a consumer runs it, inheriting the spine table', async () => {
		assert_rate_limit_census(await spine_manifest(), { exemptions: {} });
	});

	test('no production method is named like a testing backdoor, which the census skips', async () => {
		// every spec registry a production server mounts from
		const production: Array<string> = [
			...all_standard_action_specs,
			...all_cell_action_specs,
			...all_cell_audit_action_specs,
			...all_cell_field_action_specs,
			...all_cell_grant_action_specs,
			...all_cell_member_action_specs,
			...all_actor_lookup_action_specs,
			...all_actor_search_action_specs,
			...all_self_service_role_action_specs,
			...all_room_action_specs,
			...all_presence_action_specs
		].map((spec) => spec.method);
		assert.deepStrictEqual(
			production.filter((m) => m.startsWith(RATE_LIMIT_CENSUS_SKIPPED_PREFIX)),
			[]
		);
		// and every method of the test binary's mount outside the prefix is one
		// of them, so the prefix is exactly the backdoors
		const unknown = (await spine_manifest()).methods
			.map((m) => m.method)
			.filter((m) => !m.startsWith(RATE_LIMIT_CENSUS_SKIPPED_PREFIX) && !production.includes(m));
		assert.deepStrictEqual(unknown, []);
	});

	test('the manifest carries the write classes', async () => {
		const { methods } = await spine_manifest();
		const class_of = (method: string) => {
			const found = methods.find((m) => m.method === method);
			assert.ok(found, method);
			return found.rate_limit;
		};
		for (const method of [
			'cell_update',
			'cell_delete',
			'cell_grant_create',
			'cell_grant_revoke',
			'cell_field_set',
			'cell_field_remove',
			'cell_member_insert',
			'cell_member_move',
			'cell_member_remove'
		]) {
			assert.strictEqual(class_of(method), 'mutation', method);
		}
		for (const method of [
			'account_session_revoke',
			'account_session_revoke_all',
			'account_token_revoke',
			'role_grant_offer_decline',
			'role_grant_offer_retract'
		]) {
			assert.strictEqual(class_of(method), 'account', method);
		}
	});
});

describe('check_rate_limit_census', () => {
	test('fails on planted unclassed side-effecting and anonymously callable specs, listing each', () => {
		const problems = check_rate_limit_census(
			manifest(
				entry({ method: 'gizmo_write', side_effects: true }),
				entry({ method: 'gizmo_peek', account: 'none' }),
				entry({ method: 'gizmo_browse', account: 'optional' }),
				entry({ method: 'gizmo_read' })
			),
			{ exemptions: {}, inherited_exemptions: {} }
		);
		assert.strictEqual(problems.length, 3);
		assert.match(problems[0]!, /^no rate class: gizmo_write \(side_effects\)/);
		assert.match(problems[1]!, /^no rate class: gizmo_peek \(account: none\)/);
		// an optional account is anonymously callable too
		assert.match(problems[2]!, /^no rate class: gizmo_browse \(account: optional\)/);
		assert.throws(
			() =>
				assert_rate_limit_census(manifest(entry({ method: 'gizmo_write', side_effects: true })), {
					exemptions: {},
					inherited_exemptions: {}
				}),
			/rate limit census failed:\n {2}no rate class: gizmo_write/
		);
	});

	test('a classed or exempted method passes; the testing backdoors are out of scope', () => {
		const problems = check_rate_limit_census(
			manifest(
				entry({ method: 'gizmo_write', side_effects: true, rate_limit: 'mutation' }),
				entry({ method: 'gizmo_peek', account: 'none', rate_limit: 'ip' }),
				entry({ method: 'gizmo_job', side_effects: true }),
				entry({ method: '_testing_gizmo_seed', side_effects: true })
			),
			{ exemptions: { gizmo_job: 'single-account daemon' }, inherited_exemptions: {} }
		);
		assert.deepStrictEqual(problems, []);
	});

	test("an object's inherited properties are no exemption", () => {
		// `'constructor' in {}` is true; only an own key exempts
		const problems = check_rate_limit_census(
			manifest(
				entry({ method: 'constructor', side_effects: true }),
				entry({ method: 'toString', account: 'none' })
			),
			{ exemptions: {}, inherited_exemptions: {} }
		);
		assert.deepStrictEqual(problems, [
			'no rate class: constructor (side_effects) — declare a rate_limit or an exemption with its reason',
			'no rate class: toString (account: none) — declare a rate_limit or an exemption with its reason'
		]);
	});

	test('fails on stale exemptions, each named', () => {
		const problems = check_rate_limit_census(
			manifest(
				entry({ method: 'gizmo_write', side_effects: true, rate_limit: 'mutation' }),
				entry({ method: 'gizmo_read' })
			),
			{
				exemptions: { gizmo_write: 'x', gizmo_read: 'x', gizmo_gone: 'x' },
				inherited_exemptions: {}
			}
		);
		assert.deepStrictEqual(problems, [
			"stale exemption: gizmo_write — it declares rate_limit 'mutation'",
			'stale exemption: gizmo_read — neither side-effecting nor callable without an account',
			'stale exemption: gizmo_gone — no such method is mounted'
		]);
	});

	test('fails on an exemption without a reason', () => {
		const problems = check_rate_limit_census(
			manifest(entry({ method: 'gizmo_write', side_effects: true })),
			{ exemptions: { gizmo_write: ' ' }, inherited_exemptions: {} }
		);
		assert.deepStrictEqual(problems, ['exemption without a reason: gizmo_write']);
	});

	test('an inherited entry is loose when unmounted, stale when mounted and unneeded', () => {
		const inherited_exemptions = { spine_write: 'reason', spine_read: 'reason' };
		const problems = check_rate_limit_census(manifest(entry({ method: 'spine_read' })), {
			exemptions: {},
			inherited_exemptions
		});
		assert.deepStrictEqual(problems, [
			'stale exemption: spine_read — neither side-effecting nor callable without an account'
		]);
	});

	test('an inherited entry covers its method; repeating it is refused', () => {
		const inherited_exemptions = { spine_write: 'reason' };
		const mounted = manifest(entry({ method: 'spine_write', side_effects: true }));
		assert.deepStrictEqual(
			check_rate_limit_census(mounted, { exemptions: {}, inherited_exemptions }),
			[]
		);
		const problems = check_rate_limit_census(mounted, {
			exemptions: { spine_write: 'mine too' },
			inherited_exemptions
		});
		assert.strictEqual(problems.length, 1);
		assert.match(problems[0]!, /^exemption already inherited: spine_write/);
	});
});
