/**
 * The seeded-foreign runner's pure half (`id_seeding.ts`): which fields are
 * masked, the coverage lines, the params paths and nils, and the spine's own
 * seeders held to the spine's RPC registries. The calls themselves run
 * cross-process under `describe_spine_cross_suites`.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { meta } from '@fuzdev/fuz_schema/meta.ts';
import { array, object, string, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import type { IdAccess } from '#lib/id_access.ts';
import { ActingActor, Uuid } from '#lib/primitive_schemas.ts';
import {
	check_id_seeding_coverage,
	find_masked_id_fields,
	get_id_field,
	NIL_UUID,
	SPINE_ID_SEEDERS,
	to_id_seeding_plan,
	to_nil_id,
	with_id_field,
	type IdSeeder,
	type IdSeedingCoverageOptions,
	type IdSeedingSpec
} from '#lib/testing/cross_backend/id_seeding.ts';
import { DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES } from '#lib/testing/cross_backend/id_access_census.ts';
import { all_standard_action_specs } from '#lib/auth/standard_action_specs.ts';
import { all_cell_action_specs } from '#lib/auth/cell_action_specs.ts';
import { all_actor_lookup_action_specs } from '#lib/auth/actor_lookup_action_specs.ts';
import { all_actor_search_action_specs } from '#lib/auth/actor_search_action_specs.ts';
import { all_self_service_role_action_specs } from '#lib/auth/self_service_role_action_specs.ts';

const declare = (access: IdAccess) => meta(Uuid, { id_access: access });

const spec = (method: string, entries: Record<string, AnySchema>): IdSeedingSpec => ({
	method,
	input: object({ ...entries, acting: ActingActor }),
	auth: { account: 'required', actor: 'required' }
});

const seeder = (extra: Partial<IdSeeder> = {}): IdSeeder => ({
	world: () => Promise.reject(new Error('not seeded in a unit test')),
	params: () => ({}),
	...extra
});

const coverage = (
	specs: Array<IdSeedingSpec>,
	options: Partial<IdSeedingCoverageOptions> = {}
): Array<string> =>
	check_id_seeding_coverage(specs, {
		seeders: {},
		skips: {},
		overrides: {},
		inherited_seeders: {},
		...options
	});

describe('find_masked_id_fields', () => {
	test('the masked kinds are tested and the others are not', () => {
		const masked = find_masked_id_fields(
			spec('m', {
				a: declare({ kind: 'view' }),
				b: declare({ kind: 'own', grain: 'account' }),
				c: declare({ kind: 'self_or_admin' }),
				d: declare({ kind: 'admin', gate: 'field' }),
				e: declare({ kind: 'target' }),
				f: declare({ kind: 'public' }),
				g: declare({ kind: 'possession' })
			}),
			{}
		);
		assert.deepStrictEqual(
			masked.map((f) => f.path),
			['a', 'b', 'c']
		);
	});

	test('bound follows its target', () => {
		const masked = find_masked_id_fields(
			spec('m', {
				scope: declare({ kind: 'manage' }),
				in_scope: declare({ kind: 'bound', to: 'scope' }),
				who: declare({ kind: 'target' }),
				whose: declare({ kind: 'bound', to: 'who' })
			}),
			{}
		);
		assert.deepStrictEqual(
			masked.map((f) => [f.path, f.token]),
			[
				['in_scope', 'bound:scope'],
				['scope', 'manage']
			]
		);
	});

	test('delegated is tested under its override, and untested without one', () => {
		const s = spec('m', { scope_id: declare({ kind: 'delegated' }) });
		assert.deepStrictEqual(find_masked_id_fields(s, {}), []);
		assert.deepStrictEqual(
			find_masked_id_fields(s, {
				'm.scope_id': { access: { kind: 'member' }, reason: 'r' }
			}).map((f) => f.token),
			['member']
		);
		assert.deepStrictEqual(
			find_masked_id_fields(spec('m', { scope_id: declare({ kind: 'view' }) }), {
				'm.scope_id': { access: { kind: 'admin', gate: 'field' }, reason: 'r' }
			}),
			[]
		);
	});
});

describe('the spine', () => {
	/** The spine's RPC registries; the room verbs are WS-only, on no RPC mount. */
	const spine_rpc_specs: Array<IdSeedingSpec> = [
		...all_standard_action_specs,
		...all_cell_action_specs,
		...all_actor_lookup_action_specs,
		...all_actor_search_action_specs,
		...all_self_service_role_action_specs
	];

	test('its seeders cover every masked RPC method, each needed', () => {
		assert.deepStrictEqual(
			check_id_seeding_coverage(spine_rpc_specs, {
				seeders: {},
				skips: {},
				overrides: DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES
			}),
			[]
		);
		const plan = to_id_seeding_plan(spine_rpc_specs, {
			seeders: {},
			skips: {},
			overrides: DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES
		});
		for (const { spec: s, masked } of plan) {
			assert.ok(masked.length > 0, `${s.method}: an inherited seeder on no masked field`);
		}
		assert.deepStrictEqual(
			plan.map((e) => e.spec.method).sort(),
			Object.keys(SPINE_ID_SEEDERS).sort()
		);
	});

	test('no spine world owner holds admin without its reason', () => {
		for (const [method, s] of Object.entries(SPINE_ID_SEEDERS)) {
			if (s.admin_owner !== undefined) assert.ok(s.admin_owner.trim(), method);
		}
	});
});

describe('coverage lines', () => {
	const masked = spec('masked', { cell_id: declare({ kind: 'view' }) });
	const plain = spec('plain', { who: declare({ kind: 'target' }) });

	test('a masked method needs a seeder or a skip', () => {
		assert.deepStrictEqual(coverage([masked]), [
			'no id seeder: masked (cell_id) — add an id seeder or an id_seeding_skips entry with its reason'
		]);
		assert.deepStrictEqual(coverage([masked], { seeders: { masked: seeder() } }), []);
		assert.deepStrictEqual(coverage([masked], { skips: { masked: 'why' } }), []);
		assert.deepStrictEqual(coverage([masked], { inherited_seeders: { masked: seeder() } }), []);
	});

	test('a method with no masked field needs nothing, and takes a control-only seeder', () => {
		assert.deepStrictEqual(coverage([plain]), []);
		assert.deepStrictEqual(coverage([plain], { seeders: { plain: seeder() } }), []);
	});

	test('table lines', () => {
		assert.deepStrictEqual(
			coverage([masked], {
				seeders: { masked: seeder({ admin_owner: ' ', unseeded: { cell_id: '' } }) },
				skips: { masked: '' }
			}),
			[
				'id seeding skip without a reason: masked',
				'id seeding skip beside a seeder: masked',
				'admin_owner without a reason: masked',
				'unseeded without a reason: masked.cell_id'
			]
		);
	});

	test('an inherited key is replaced only with a reason', () => {
		const inherited_seeders = { masked: seeder() };
		assert.deepStrictEqual(
			coverage([masked], { seeders: { masked: seeder() }, inherited_seeders }),
			[
				'id seeder already inherited: masked — the spine seeds it; pass only your own, or replaces_inherited with its reason'
			]
		);
		assert.deepStrictEqual(
			coverage([masked], {
				seeders: { masked: seeder({ replaces_inherited: 'a classroom world' }) },
				inherited_seeders
			}),
			[]
		);
		assert.deepStrictEqual(
			coverage([masked], {
				seeders: { masked: seeder({ replaces_inherited: '' }) },
				inherited_seeders
			}),
			['replaces_inherited without a reason: masked']
		);
		assert.deepStrictEqual(
			coverage([masked], { seeders: { masked: seeder({ replaces_inherited: 'why' }) } }),
			['stale replaces_inherited: masked — the spine seeds no masked']
		);
	});

	test('a skip drops an inherited seeder', () => {
		const plan = to_id_seeding_plan([masked], {
			seeders: {},
			skips: { masked: 'why' },
			overrides: {},
			inherited_seeders: { masked: seeder() }
		});
		assert.deepStrictEqual(plan, []);
	});

	test('stale lines', () => {
		assert.deepStrictEqual(
			coverage([masked, plain], {
				seeders: {
					gone: seeder(),
					masked: seeder({ unseeded: { other_id: 'why' } })
				},
				skips: { absent: 'why', plain: 'why' },
				inherited_seeders: { unmounted: seeder() }
			}),
			[
				'stale unseeded entry: masked.other_id — masked has no masked id field other_id',
				'stale id seeder: gone — no such method is mounted',
				'stale id seeding skip: absent — no such method is mounted',
				'stale id seeding skip: plain — plain has no masked id field'
			]
		);
	});

	test('a nil entry names a masked field', () => {
		assert.deepStrictEqual(
			coverage([masked], { seeders: { masked: seeder({ nil: { other_id: '' } }) } }),
			['stale nil entry: masked.other_id — masked has no masked id field other_id']
		);
	});

	test('a name-detected field needs a nil', () => {
		const named = spec('named', {
			room_id: meta(string, { id_access: { kind: 'own', grain: 'connection' } })
		});
		assert.deepStrictEqual(coverage([named], { seeders: { named: seeder() } }), [
			"no nil for a name-detected field: named.room_id — give the seeder's nil"
		]);
		assert.deepStrictEqual(
			coverage([named], { seeders: { named: seeder({ nil: { room_id: '' } }) } }),
			[]
		);
	});

	test('a protocol or testing method is out of scope', () => {
		assert.deepStrictEqual(coverage([spec('_testing_x', { id: declare({ kind: 'view' }) })]), []);
	});
});

describe('params paths', () => {
	const params = { a: 'x', principal: { actor_id: 'p' }, ids: ['1', '2'] };

	test('get_id_field reads a key, a nested key, and an array whole', () => {
		assert.strictEqual(get_id_field(params, 'a'), 'x');
		assert.strictEqual(get_id_field(params, 'principal.actor_id'), 'p');
		assert.deepStrictEqual(get_id_field(params, 'ids[]'), ['1', '2']);
		assert.strictEqual(get_id_field(params, 'missing.x'), undefined);
	});

	test('with_id_field copies and replaces', () => {
		const next = with_id_field(params, 'principal.actor_id', 'q');
		assert.deepStrictEqual(next, { a: 'x', principal: { actor_id: 'q' }, ids: ['1', '2'] });
		assert.strictEqual(params.principal.actor_id, 'p');
		assert.deepStrictEqual(with_id_field(params, 'ids[]', ['n']).ids, ['n']);
	});

	test('a record path is refused', () => {
		assert.throws(() => get_id_field(params, 'map{}'), /record paths are unsupported/);
	});

	test('find_masked_id_fields reads array paths as the runner writes them', () => {
		const masked = find_masked_id_fields(
			spec('m', { ids: meta(array(Uuid), { id_access: { kind: 'view' } }) }),
			{}
		);
		assert.deepStrictEqual(
			masked.map((f) => f.path),
			['ids[]']
		);
	});
});

describe('to_nil_id', () => {
	test('by detected format, keeping a prefix', () => {
		assert.strictEqual(to_nil_id('uuid', 'anything'), NIL_UUID);
		const hash = 'a'.repeat(64);
		assert.strictEqual(to_nil_id('hash', hash), '0'.repeat(64));
		assert.strictEqual(to_nil_id('hash', `blake3:${hash}`), `blake3:${'0'.repeat(64)}`);
		assert.strictEqual(to_nil_id('token', 'tok_abcDEF123_-x'), 'tok_000000000000');
		assert.strictEqual(to_nil_id('name', 'room'), undefined);
	});
});
