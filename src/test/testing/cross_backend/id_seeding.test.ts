/**
 * The seeded-foreign runner's pure half (`id_seeding.ts`): which fields are
 * masked, the coverage lines, the level boundaries and the two-way check of
 * their deviations, the compared answer, the params paths and nils, and the
 * spine's own seeders held to the spine's RPC registries. The calls themselves run
 * cross-process under `describe_spine_cross_suites`; here only their count, over a
 * fake transport.
 *
 * @module
 */

import { afterAll, assert, describe, test } from 'vitest';
import { meta } from '@fuzdev/fuz_schema/meta.ts';
import { array, object, string, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import type { IdAccess } from '#lib/id_access.ts';
import { ActingActor, Uuid } from '#lib/primitive_schemas.ts';
import {
	check_id_level_deviations,
	id_at_call_deviates,
	check_id_seeding_coverage,
	ID_LEVEL_BOUNDARIES,
	to_id_level_boundary,
	to_control_nils,
	to_id_answer_refusal,
	to_id_seeded_answer,
	find_masked_id_fields,
	get_id_field,
	NIL_UUID,
	register_id_seeding_tests,
	SPINE_ID_SEEDERS,
	to_id_seeding_plan,
	to_nil_id,
	with_id_field,
	type IdLevel,
	type IdLevelDeviation,
	type IdSeededWorld,
	type IdSeeder,
	type IdSeedingCoverageOptions,
	type IdSeedingSpec
} from '#lib/testing/cross_backend/id_seeding.ts';
import type { BackendCapabilities } from '#lib/testing/cross_backend/capabilities.ts';
import type { TestFixture } from '#lib/testing/cross_backend/setup.ts';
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

	test('every view, edit and manage field it seeds is leveled, none unleveled', () => {
		for (const { spec: s, seeder: sd, masked } of to_id_seeding_plan(spine_rpc_specs, {
			seeders: {},
			skips: {},
			overrides: DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES
		})) {
			assert.strictEqual(sd.unleveled, undefined, s.method);
			for (const field of masked) {
				if (to_id_level_boundary(field.token) === null) continue;
				assert.ok(Object.hasOwn(sd.levels ?? {}, field.path), `${s.method}.${field.path}`);
			}
		}
	});

	test('its level deviations are the known ones', () => {
		const deviations = Object.entries(SPINE_ID_SEEDERS).flatMap(([method, s]) =>
			Object.entries(s.level_deviations ?? {}).map(
				([path, d]) => `${method}.${path} ${d.side}${d.side === 'below' ? ` ${d.refusal}` : ''}`
			)
		);
		assert.deepStrictEqual(deviations, []);
	});
});

describe('coverage lines', () => {
	// a kind with no level boundary, so its lines are the coverage check's alone
	const masked = spec('masked', { cell_id: declare({ kind: 'own', grain: 'actor' }) });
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

	test('a view, edit or manage field needs a level boundary, or a reason it has none', () => {
		const leveled = spec('leveled', {
			a: declare({ kind: 'view' }),
			b: declare({ kind: 'edit' }),
			c: declare({ kind: 'manage' }),
			d: declare({ kind: 'own', grain: 'actor' })
		});
		const raise = () => Promise.resolve();
		assert.deepStrictEqual(coverage([leveled], { seeders: { leveled: seeder() } }), [
			"no level boundary: leveled.a (view) — give the seeder's levels entry, or unleveled with its reason",
			"no level boundary: leveled.b (edit) — give the seeder's levels entry, or unleveled with its reason",
			"no level boundary: leveled.c (manage) — give the seeder's levels entry, or unleveled with its reason"
		]);
		assert.deepStrictEqual(
			coverage([leveled], {
				seeders: {
					leveled: seeder({ levels: { a: raise, b: raise }, unleveled: { c: 'no edit level' } })
				}
			}),
			[]
		);
		// an inherited seeder is held the same
		assert.strictEqual(coverage([leveled], { inherited_seeders: { leveled: seeder() } }).length, 3);
	});

	test('level table lines', () => {
		const leveled = spec('leveled', {
			a: declare({ kind: 'view' }),
			d: declare({ kind: 'own', grain: 'actor' })
		});
		const raise = () => Promise.resolve();
		assert.deepStrictEqual(
			coverage([leveled], {
				seeders: {
					leveled: seeder({
						levels: { a: raise, d: raise },
						unleveled: { a: ' ' },
						level_deviations: {
							a: { side: 'at', reason: '' },
							x: { side: 'below', refusal: 'refused', reason: 'r' }
						}
					})
				}
			}),
			[
				'unleveled without a reason: leveled.a',
				'level deviation without a reason: leveled.a',
				'stale levels entry: leveled.d — leveled has no masked view, edit or manage field d',
				'stale level_deviations entry: leveled.x — leveled has no masked view, edit or manage field x',
				'levels beside unleveled: leveled.a'
			]
		);
		assert.deepStrictEqual(
			coverage([leveled], {
				seeders: {
					leveled: seeder({
						unleveled: { a: 'why' },
						level_deviations: { a: { side: 'at', reason: 'r' } }
					})
				}
			}),
			["level deviation on an unleveled field: leveled.a — only a leveled field's boundary runs"]
		);
	});

	test('an at deviation is refused at manage, where the call at the level is the control', () => {
		const managed = spec('managed', {
			a: declare({ kind: 'manage' }),
			b: declare({ kind: 'view' })
		});
		const raise = () => Promise.resolve();
		const with_side = (side: 'below' | 'at') =>
			coverage([managed], {
				seeders: {
					managed: seeder({
						levels: { a: raise, b: raise },
						level_deviations: {
							a:
								side === 'below'
									? { side, refusal: 'refused', reason: 'r' }
									: { side, reason: 'r' },
							b: { side: 'at', reason: 'r' }
						}
					})
				}
			});
		assert.deepStrictEqual(with_side('at'), [
			"level deviation at manage: managed.a — the owner's own control is the call at manage; one answering as nil is a world that plants nothing"
		]);
		assert.deepStrictEqual(with_side('below'), []);
	});

	test('a below deviation names its refusal, an at deviation none, and no other side is known', () => {
		const leveled = spec('leveled', { a: declare({ kind: 'edit' }) });
		const raise = () => Promise.resolve();
		const with_deviation = (deviation: unknown) =>
			coverage([leveled], {
				seeders: {
					leveled: seeder({
						levels: { a: raise },
						level_deviations: { a: deviation as IdLevelDeviation }
					})
				}
			});
		assert.deepStrictEqual(with_deviation({ side: 'below', reason: 'r' }), [
			"below deviation without a refusal: leveled.a — name the error code (data.reason) the caller one level below is refused with, so an admission can't pass as a deviation"
		]);
		assert.deepStrictEqual(with_deviation({ side: 'below', refusal: ' ', reason: 'r' }), [
			"below deviation without a refusal: leveled.a — name the error code (data.reason) the caller one level below is refused with, so an admission can't pass as a deviation"
		]);
		assert.deepStrictEqual(with_deviation({ side: 'at', refusal: 'refused', reason: 'r' }), [
			'refusal on an at deviation: leveled.a — only a below deviation is a refusal; the call at the level answers as nil'
		]);
		assert.deepStrictEqual(with_deviation({ side: 'above', reason: 'r' }), [
			'level deviation with an unknown side: leveled.a'
		]);
		assert.deepStrictEqual(with_deviation({ side: 'below', refusal: 'refused', reason: 'r' }), []);
		assert.deepStrictEqual(with_deviation({ side: 'at', reason: 'r' }), []);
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

describe('level boundaries', () => {
	test('one level below and at each leveled kind', () => {
		assert.deepStrictEqual(to_id_level_boundary('view'), { below: 'stranger', at: 'view' });
		assert.deepStrictEqual(to_id_level_boundary('edit'), { below: 'view', at: 'edit' });
		assert.deepStrictEqual(to_id_level_boundary('manage'), { below: 'edit', at: 'owner' });
		assert.deepStrictEqual(Object.keys(ID_LEVEL_BOUNDARIES), ['view', 'edit', 'manage']);
	});

	test('the other masked kinds have none, bound included', () => {
		for (const token of ['own:actor', 'member', 'self_or_admin', 'bound:cell_id', 'target']) {
			assert.strictEqual(to_id_level_boundary(token), null, token);
		}
	});
});

describe('check_id_level_deviations', () => {
	const below = { side: 'below', refusal: 'refused', reason: 'r' } as const;
	const at = { side: 'at', reason: 'r' } as const;

	test('no deviation and none listed passes', () => {
		assert.deepStrictEqual(
			check_id_level_deviations(
				'm',
				[
					{
						path: 'a',
						below_deviates: false,
						below_status: 404,
						below_refusal: null,
						at_deviates: false
					}
				],
				{}
			),
			[]
		);
	});

	test('a listed deviation that holds passes', () => {
		assert.deepStrictEqual(
			check_id_level_deviations(
				'm',
				[
					{
						path: 'a',
						below_deviates: true,
						below_status: 403,
						below_refusal: 'refused',
						at_deviates: false
					},
					{
						path: 'b',
						below_deviates: false,
						below_status: 404,
						below_refusal: null,
						at_deviates: true
					}
				],
				{ a: below, b: at }
			),
			[]
		);
	});

	test('an unlisted deviation fails, either side', () => {
		const lines = check_id_level_deviations(
			'm',
			[
				{
					path: 'a',
					below_deviates: true,
					below_status: 403,
					below_refusal: 'refused',
					at_deviates: true
				}
			],
			{}
		);
		assert.strictEqual(lines.length, 2);
		assert.ok(lines[0]!.startsWith('level deviation not listed: m.a (below)'), lines[0]);
		assert.ok(lines[1]!.startsWith('level deviation not listed: m.a (at)'), lines[1]);
	});

	test('a listed deviation that stopped deviating fails as stale', () => {
		assert.deepStrictEqual(
			check_id_level_deviations(
				'm',
				[
					{
						path: 'a',
						below_deviates: false,
						below_status: 404,
						below_refusal: null,
						at_deviates: false
					}
				],
				{
					a: below
				}
			),
			[
				'stale level deviation: m.a (below) — it no longer deviates there; drop or move its level_deviations entry'
			]
		);
	});

	test('a listed deviation on a field no call reached fails, unless unseeded', () => {
		assert.deepStrictEqual(check_id_level_deviations('m', [], { a: below }), [
			'level deviation never called: m.a — no call reached the field, so nothing checked it deviates'
		]);
		assert.deepStrictEqual(check_id_level_deviations('m', [], { a: below }, { a: 'why' }), []);
	});

	test('a listed below deviation must be its named refusal, never an admission', () => {
		const observe = (below_status: number, below_refusal: string | null) =>
			check_id_level_deviations(
				'm',
				[{ path: 'a', below_deviates: true, below_status, below_refusal, at_deviates: false }],
				{ a: below }
			);
		assert.deepStrictEqual(observe(403, 'refused'), []);
		assert.deepStrictEqual(observe(200, null), [
			'below deviation not its refusal: m.a — the caller one level below must be refused with refused, and was not refused: an admission is a mask leak, never a deviation'
		]);
		assert.deepStrictEqual(observe(403, 'other_code'), [
			'below deviation not its refusal: m.a — the caller one level below must be refused with refused, and was refused with other_code'
		]);
		assert.deepStrictEqual(observe(403, null), [
			'below deviation not its refusal: m.a — the caller one level below must be refused with refused, and was refused (status 403) naming no data.reason'
		]);
	});

	test('a deviation on the other side than listed fails both ways', () => {
		const lines = check_id_level_deviations(
			'm',
			[
				{
					path: 'a',
					below_deviates: false,
					below_status: 404,
					below_refusal: null,
					at_deviates: true
				}
			],
			{
				a: below
			}
		);
		assert.strictEqual(lines.length, 2);
		assert.ok(lines[0]!.startsWith('level deviation not listed: m.a (at)'), lines[0]);
		assert.ok(lines[1]!.startsWith('stale level deviation: m.a (below)'), lines[1]);
	});
});

describe('to_id_seeded_answer', () => {
	const raw = (headers: Record<string, string>, set_cookies: Array<string> = []) => ({
		status: 404,
		headers,
		set_cookies,
		body: {
			jsonrpc: '2.0',
			id: 'test',
			error: { code: -32003, message: 'm', data: { reason: 'r' } }
		}
	});

	test('the body is the error or the result, and headers compare by value', () => {
		const answer = to_id_seeded_answer(
			raw({ 'content-type': 'application/json', 'x-a': '1' }),
			'm'
		);
		assert.deepStrictEqual(answer, {
			status: 404,
			body: { code: -32003, message: 'm', data: { reason: 'r' } },
			headers: { 'content-type': 'application/json', 'x-a': '1' },
			set_cookies: []
		});
		assert.notDeepEqual(
			to_id_seeded_answer(raw({ 'content-type': 'application/json', 'x-a': '2' }), 'm'),
			answer
		);
		const ok = to_id_seeded_answer(
			{
				status: 200,
				headers: {},
				set_cookies: [],
				body: { jsonrpc: '2.0', id: 'test', result: { x: 1 } }
			},
			'm'
		);
		assert.deepStrictEqual(ok.body, { x: 1 });
	});

	test('the volatile headers are left out, and every Set-Cookie line kept', () => {
		const answer = to_id_seeded_answer(
			raw(
				{
					connection: 'keep-alive',
					'content-length': '90',
					date: 'Wed, 16 Dec 2026 00:00:00 GMT',
					'keep-alive': 'timeout=5',
					'transfer-encoding': 'chunked',
					'set-cookie': 'b=2',
					'content-type': 'application/json'
				},
				['a=1', 'b=2']
			),
			'm'
		);
		assert.deepStrictEqual(answer.headers, { 'content-type': 'application/json' });
		assert.deepStrictEqual(answer.set_cookies, ['a=1', 'b=2']);
	});
});

describe('to_id_answer_refusal', () => {
	const answer = (status: number, body: unknown) => ({
		status,
		body,
		headers: {},
		set_cookies: []
	});

	test("a 4xx's data.reason is its refusal", () => {
		assert.strictEqual(
			to_id_answer_refusal(answer(403, { code: -32003, message: 'm', data: { reason: 'nope' } })),
			'nope'
		);
		assert.strictEqual(
			to_id_answer_refusal(answer(404, { code: -32004, message: 'm', data: { reason: 'gone' } })),
			'gone'
		);
	});

	test('an admission, a 5xx, or a 4xx naming no code is no refusal', () => {
		// a result that happens to carry a reason is still an admission
		assert.strictEqual(to_id_answer_refusal(answer(200, { data: { reason: 'nope' } })), null);
		assert.strictEqual(
			to_id_answer_refusal(answer(500, { code: -32603, message: 'm', data: { reason: 'x' } })),
			null
		);
		assert.strictEqual(to_id_answer_refusal(answer(403, { code: -32003, message: 'm' })), null);
		assert.strictEqual(
			to_id_answer_refusal(answer(403, { code: -32003, message: 'm', data: { reason: 1 } })),
			null
		);
		assert.strictEqual(to_id_answer_refusal(answer(403, null)), null);
	});
});

describe('id_at_call_deviates', () => {
	const answer = (status: number, reason: string) => ({
		status,
		body: { data: { reason } },
		headers: {},
		set_cookies: []
	});
	const nil = answer(404, 'cell_not_found');

	test('an answer as the nil deviates', () => {
		assert.ok(id_at_call_deviates(answer(404, 'cell_not_found'), nil));
	});

	test('a refusal unlike the nil deviates too', () => {
		assert.ok(id_at_call_deviates(answer(403, 'forbidden'), nil));
		assert.ok(id_at_call_deviates(answer(404, 'cell_member_not_found'), nil));
	});

	test('an admission does not deviate', () => {
		assert.ok(!id_at_call_deviates(answer(200, 'ok'), nil));
	});

	test('a call not yet made does not deviate', () => {
		assert.ok(!id_at_call_deviates(null, nil));
	});
});

describe('to_control_nils', () => {
	const answer = (status: number, reason: string) => ({
		status,
		body: { data: { reason } },
		headers: {},
		set_cookies: []
	});
	const nil = answer(404, 'not_found');
	const admitted = answer(200, 'ok');

	test("an arm's unleveled nils, and no other arm's", () => {
		assert.deepStrictEqual(
			to_control_nils(
				0,
				[
					{ path: 'a', arm: 0, nil },
					{ path: 'b', arm: 1, nil }
				],
				[]
			),
			[{ path: 'a', nil }]
		);
	});

	test('a leveled nil the call at the level answered unlike is proved, and left out', () => {
		assert.deepStrictEqual(to_control_nils(0, [], [{ path: 'v', arm: 0, nil, at: admitted }]), []);
	});

	test("a leveled nil the call at the level was refused on otherwise is the control's to prove", () => {
		assert.deepStrictEqual(
			to_control_nils(0, [], [{ path: 'v', arm: 0, nil, at: answer(403, 'forbidden') }]),
			[{ path: 'v', nil }]
		);
	});

	test("a leveled nil the call at the level answered as is the control's to prove", () => {
		assert.deepStrictEqual(
			to_control_nils(0, [], [{ path: 'v', arm: 0, nil, at: answer(404, 'not_found') }]),
			[{ path: 'v', nil }]
		);
	});

	test('a manage field, its call at the level the control itself, is left to the deviation check', () => {
		assert.deepStrictEqual(to_control_nils(0, [], [{ path: 'm', arm: 0, nil, at: null }]), []);
	});

	test('unleveled first, then leveled, each in the order given', () => {
		assert.deepStrictEqual(
			to_control_nils(
				0,
				[{ path: 'u', arm: 0, nil }],
				[
					{ path: 'x', arm: 0, nil, at: nil },
					{ path: 'y', arm: 1, nil, at: nil }
				]
			).map((n) => n.path),
			['u', 'x']
		);
	});
});

describe('the seeded run reuses the stranger pass', () => {
	// A fake backend over two worlds: a field naming its own world's row, or
	// world B's row once the caller holds the field's level there, admits;
	// anything else, the nil included, is the one 404.
	const LEVEL_RANK: Record<IdLevel, number> = { view: 1, edit: 2 };
	const NEEDS: Record<string, IdLevel> = { edit_id: 'edit', view_id: 'view' };
	const counts: Map<string, number> = new Map();
	let worlds: Array<IdSeededWorld> = [];
	let held: Map<string, IdLevel> = new Map();
	const admits = (params: Record<string, unknown>): boolean => {
		const [a, b] = worlds;
		return Object.entries(NEEDS).every(([path, needs]) => {
			if (!Object.hasOwn(params, path)) return true;
			const value = params[path];
			if (value === a!.rows[path]) return true;
			const level = held.get(path);
			return (
				value === b!.rows[path] && level !== undefined && LEVEL_RANK[level] >= LEVEL_RANK[needs]
			);
		});
	};
	const transport = async (_url: string, init: RequestInit): Promise<Response> => {
		const { id, method, params } = JSON.parse(init.body as string);
		counts.set(method, (counts.get(method) ?? 0) + 1);
		const body = admits(params)
			? { jsonrpc: '2.0', id, result: { ok: true } }
			: {
					jsonrpc: '2.0',
					id,
					error: { code: -32004, message: 'not found', data: { reason: 'row_not_found' } }
				};
		return new Response(JSON.stringify(body), {
			status: 'error' in body ? 404 : 200,
			headers: { 'content-type': 'application/json' }
		});
	};
	const fixture = { fresh_transport: () => transport } as unknown as TestFixture;
	let world_count = 0;
	const fake_seeder = (paths: Array<string>): IdSeeder => ({
		world: async () => {
			world_count++;
			const world: IdSeededWorld = {
				owner: {
					account: { id: `account_${world_count}` },
					create_session_headers: () => ({})
				} as unknown as IdSeededWorld['owner'],
				rows: Object.fromEntries(paths.map((p) => [p, crypto.randomUUID()]))
			};
			worlds.push(world);
			return world;
		},
		params: (world) => Object.fromEntries(paths.map((p) => [p, world.rows[p]])),
		admin_owner: 'a fake backend has no admin listing',
		levels: Object.fromEntries(
			paths.map((p) => [
				p,
				async (
					_fixture: TestFixture,
					_context: unknown,
					_world: unknown,
					_caller: unknown,
					level: IdLevel
				) => {
					held.set(p, level);
				}
			])
		)
	});
	const seeders = {
		fake_view: fake_seeder(['view_id']),
		fake_edit_view: fake_seeder(['edit_id', 'view_id'])
	};
	register_id_seeding_tests({
		specs: [
			spec('fake_view', { view_id: declare({ kind: 'view' }) }),
			spec('fake_edit_view', {
				edit_id: declare({ kind: 'edit' }),
				view_id: declare({ kind: 'view' })
			})
		],
		seeders,
		skips: {},
		overrides: {},
		inherited_seeders: {},
		setup_test: async () => {
			worlds = [];
			held = new Map();
			return fixture;
		},
		rpc_path: '/api/rpc',
		capabilities: {} as BackendCapabilities
	});

	// the counts are read after every registered test ran, whichever ran
	afterAll(() => {
		// a view field alone: its below call is the stranger pass's, two calls
		// fewer — the stranger pass (2), the call at view (1), the control (1)
		if (counts.has('fake_view')) assert.strictEqual(counts.get('fake_view'), 4);
		// a view field after an edit field calls again, a raise having run: the
		// stranger pass (2 + 2), edit's below after its raise (2), view's below
		// again (2), the calls at each level (2), the control (1)
		if (counts.has('fake_edit_view')) assert.strictEqual(counts.get('fake_edit_view'), 11);
	});
});
