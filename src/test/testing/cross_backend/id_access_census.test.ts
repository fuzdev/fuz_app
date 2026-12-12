/**
 * The id-access census (`id_access_census.ts`) — each line over planted
 * specs, its order, and the spine's own spec registries held to it in-process
 * with the reference mount's overrides, as the cross call holds a declared
 * surface.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';
import { meta } from '@fuzdev/fuz_schema/meta.ts';
import { object, optional, string, type AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import { find_id_access_fields, type IdAccess, type IdAccessOverride } from '#lib/id_access.ts';
import { ActingActor, Uuid } from '#lib/primitive_schemas.ts';
import {
	assert_id_access_census,
	assert_rpc_surface_id_access_census,
	check_id_access_census,
	DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES,
	ID_ACCESS_CENSUS_SKIPPED_PREFIX,
	SPINE_ID_ACCESS_EXEMPTIONS,
	type IdAccessCensusOptions,
	type IdAccessCensusSpec
} from '#lib/testing/cross_backend/id_access_census.ts';
import { all_standard_action_specs } from '#lib/auth/standard_action_specs.ts';
import { all_cell_action_specs } from '#lib/auth/cell_action_specs.ts';
import { all_actor_lookup_action_specs } from '#lib/auth/actor_lookup_action_specs.ts';
import { all_actor_search_action_specs } from '#lib/auth/actor_search_action_specs.ts';
import { all_self_service_role_action_specs } from '#lib/auth/self_service_role_action_specs.ts';
import { all_room_action_specs } from '#lib/actions/room_action_specs.ts';

import { SPINE_REFERENCE_ID_ACCESS_OVERRIDES } from '../../cross_backend/spine_cross_suites_options.ts';

const VIEW: IdAccess = { kind: 'view' };
const EDIT: IdAccess = { kind: 'edit' };
const DELEGATED: IdAccess = { kind: 'delegated' };
const ADMIN_ROLE: IdAccess = { kind: 'admin', gate: 'role' };
const ADMIN_FIELD: IdAccess = { kind: 'admin', gate: 'field' };
const bound = (to: string): IdAccess => ({ kind: 'bound', to });
const declare = (access: IdAccess) => meta(Uuid, { id_access: access });

/** A planted spec over `entries`, behind `roles` when given. */
const spec = (
	method: string,
	entries: Record<string, AnySchema>,
	roles?: Array<string>
): IdAccessCensusSpec => ({
	method,
	input: object({ ...entries, acting: ActingActor }),
	auth: { account: 'required', actor: 'required', ...(roles && { roles }) }
});

const override = (access: IdAccess, reason = 'a reason'): IdAccessOverride => ({ access, reason });

const census = (
	specs: Array<IdAccessCensusSpec>,
	options: Partial<IdAccessCensusOptions> = {}
): Array<string> => check_id_access_census(specs, { exemptions: {}, overrides: {}, ...options });

/** Every spine spec registry a production server mounts from, each spec once. */
const spine_specs: Array<IdAccessCensusSpec> = [
	...all_standard_action_specs,
	...all_cell_action_specs,
	...all_actor_lookup_action_specs,
	...all_actor_search_action_specs,
	...all_self_service_role_action_specs,
	...all_room_action_specs
];

describe('the spine', () => {
	test('each spine method is in one registry once', () => {
		const methods = spine_specs.map((s) => s.method);
		assert.strictEqual(new Set(methods).size, methods.length);
	});

	test('passes with the reference overrides, inheriting the spine table', () => {
		assert_id_access_census(spine_specs, {
			exemptions: {},
			overrides: SPINE_REFERENCE_ID_ACCESS_OVERRIDES
		});
	});

	test('passes with the spine table as its own', () => {
		assert_id_access_census(spine_specs, {
			exemptions: SPINE_ID_ACCESS_EXEMPTIONS,
			overrides: SPINE_REFERENCE_ID_ACCESS_OVERRIDES,
			inherited_exemptions: {}
		});
	});

	test('every delegated field asks its mounting to restate it', () => {
		assert.deepStrictEqual(census(spine_specs), [
			"delegated without an override: role_grant_assign.scope_id — the mounting's predicate decides it, restate its concrete kind in an override",
			"delegated without an override: role_grant_offer_create.scope_id — the mounting's predicate decides it, restate its concrete kind in an override",
			"delegated without an override: room_join.room_id — the mounting's predicate decides it, restate its concrete kind in an override",
			"delegated without an override: room_watch.room_id — the mounting's predicate decides it, restate its concrete kind in an override"
		]);
	});

	test('the surface census reads each method of the endpoints once, then the extra specs', () => {
		const actions = [...all_standard_action_specs].map((spec) => ({
			spec,
			handler: () => undefined
		}));
		assert_rpc_surface_id_access_census({
			rpc_endpoints: [{ path: '/api/rpc', actions }],
			// a live mount repeating a declared method reads it once
			live_rpc_endpoints: [{ path: '/api/rpc', actions: actions.slice(0, 1) }],
			session_cookie_name: 'fuz_session',
			exemptions: {},
			overrides: DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES
		});
		assert.throws(
			() =>
				assert_rpc_surface_id_access_census({
					rpc_endpoints: [{ path: '/api/rpc', actions }],
					session_cookie_name: 'fuz_session',
					extra_specs: all_room_action_specs,
					exemptions: {},
					overrides: DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES
				}),
			/delegated without an override: room_join\.room_id/
		);
	});

	test('the default offer overrides fit the standard bundle, which mounts no room verbs', () => {
		assert.deepStrictEqual(
			census([...all_standard_action_specs], {
				overrides: DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES
			}),
			[]
		);
	});

	test('no spine id field is exempt, and every one is declared', () => {
		assert.deepStrictEqual(SPINE_ID_ACCESS_EXEMPTIONS, {});
		for (const s of spine_specs) {
			for (const field of find_id_access_fields(s.input)) {
				assert.strictEqual(field.declared.length, 1, `${s.method}.${field.path}`);
				assert.notOk(field.undeclared_occurrence, `${s.method}.${field.path}`);
			}
		}
	});
});

describe('table lines', () => {
	const undeclared = [spec('m', { x_id: Uuid })];

	test('an exemption without a reason', () => {
		assert.deepStrictEqual(census(undeclared, { exemptions: { 'm.x_id': ' ' } }), [
			'exemption without a reason: m.x_id'
		]);
	});

	test('an exemption repeating an inherited one', () => {
		assert.deepStrictEqual(
			census(undeclared, {
				exemptions: { 'm.x_id': 'mine' },
				inherited_exemptions: { 'm.x_id': 'the spine’s' }
			}),
			["exemption already inherited: m.x_id — the spine's table exempts it, pass only your own"]
		);
	});

	test('an inherited exemption without a reason', () => {
		assert.deepStrictEqual(census(undeclared, { inherited_exemptions: { 'm.x_id': '' } }), [
			'inherited exemption without a reason: m.x_id'
		]);
	});

	test('a malformed exemption key, and no stale line for it', () => {
		assert.deepStrictEqual(census([], { exemptions: { nodot: 'r', '.x_id': 'r', 'm.': 'r' } }), [
			"malformed exemption key: nodot — name it 'method.field'",
			"malformed exemption key: .x_id — name it 'method.field'",
			"malformed exemption key: m. — name it 'method.field'"
		]);
	});

	const declared = [spec('m', { x_id: declare(EDIT) })];

	test('an override without a reason', () => {
		assert.deepStrictEqual(census(declared, { overrides: { 'm.x_id': override(VIEW, '') } }), [
			'override without a reason: m.x_id'
		]);
	});

	test('a malformed override key', () => {
		assert.deepStrictEqual(census([], { overrides: { nodot: override(VIEW) } }), [
			"malformed override key: nodot — name it 'method.field'"
		]);
	});

	test('an override to delegated', () => {
		assert.deepStrictEqual(census(declared, { overrides: { 'm.x_id': override(DELEGATED) } }), [
			'override to delegated: m.x_id — restate a concrete kind'
		]);
	});
});

describe('field lines', () => {
	test('conflicting declarations', () => {
		assert.deepStrictEqual(
			census([spec('m', { x_id: meta(optional(declare(VIEW)), { id_access: EDIT }) })]),
			['conflicting id_access declarations: m.x_id (edit, view) — declare one']
		);
	});

	test('no id access', () => {
		assert.deepStrictEqual(census([spec('m', { x_id: Uuid, name_id: string })]), [
			'no id access: m.name_id (name) — declare an id_access or an exemption with its reason',
			'no id access: m.x_id (uuid) — declare an id_access or an exemption with its reason'
		]);
	});

	test('a declaration on a non-id field', () => {
		assert.deepStrictEqual(census([spec('m', { label: meta(string, { id_access: VIEW }) })]), [
			'id_access on a non-id field: m.label — no uuid, hash or API token id format, and no id name'
		]);
	});

	test('a declaration on acting', () => {
		const input = object({
			acting: meta(ActingActor, { id_access: { kind: 'own', grain: 'actor' } })
		});
		assert.deepStrictEqual(
			census([{ method: 'm', input, auth: { account: 'required', actor: 'required' } }]),
			['id_access on acting: m.acting — acting is own:actor on every method, declared once']
		);
	});

	test('an exemption on a declared field', () => {
		assert.deepStrictEqual(
			census([spec('m', { x_id: declare(VIEW) })], { exemptions: { 'm.x_id': 'r' } }),
			['exemption on a declared field: m.x_id — it declares view']
		);
	});

	test('an override on an exempted field', () => {
		assert.deepStrictEqual(
			census([spec('m', { x_id: Uuid })], {
				exemptions: { 'm.x_id': 'r' },
				overrides: { 'm.x_id': override(VIEW) }
			}),
			['override on an exempted field: m.x_id']
		);
	});

	test('an override restating the declaration', () => {
		assert.deepStrictEqual(
			census([spec('m', { x_id: declare(VIEW) })], { overrides: { 'm.x_id': override(VIEW) } }),
			['override restates the declaration: m.x_id — it already declares view']
		);
	});

	test('admin:role without an admin role gate', () => {
		assert.deepStrictEqual(census([spec('m', { x_id: declare(ADMIN_ROLE) })]), [
			"admin:role without an admin role gate: m.x_id — the method's roles are not all admin or keeper; a handler-level gate declares admin:field"
		]);
		assert.deepStrictEqual(census([spec('m', { x_id: declare(ADMIN_ROLE) }, ['keeper'])]), []);
		assert.deepStrictEqual(census([spec('m', { x_id: declare(ADMIN_ROLE) }, ['admin'])]), []);
		assert.deepStrictEqual(
			census([spec('m', { x_id: declare(ADMIN_ROLE) }, ['admin', 'keeper'])]),
			[]
		);
	});

	// gates are any-of, so a mixed gate admits a teacher
	test('a mixed role gate is not admin-gated', () => {
		assert.deepStrictEqual(
			census([spec('m', { x_id: declare(ADMIN_ROLE) }, ['admin', 'teacher'])]),
			[
				"admin:role without an admin role gate: m.x_id — the method's roles are not all admin or keeper; a handler-level gate declares admin:field"
			]
		);
		assert.deepStrictEqual(
			census([spec('m', { x_id: declare(ADMIN_FIELD) }, ['admin', 'teacher'])]),
			[]
		);
	});

	test('admin:field on an admin-gated method', () => {
		assert.deepStrictEqual(census([spec('m', { x_id: declare(ADMIN_FIELD) }, ['admin'])]), [
			'admin:field on an admin-gated method: m.x_id — its roles are all admin or keeper, declare admin:role'
		]);
		assert.deepStrictEqual(census([spec('m', { x_id: declare(ADMIN_FIELD) })]), []);
	});

	test('bound to itself', () => {
		assert.deepStrictEqual(census([spec('m', { x_id: declare(bound('x_id')) })]), [
			'bound to itself: m.x_id'
		]);
	});

	test('bound to an undeclared field, here or only in another method', () => {
		assert.deepStrictEqual(
			census([spec('m', { a_id: declare(bound('b_id')) }), spec('n', { b_id: declare(VIEW) })]),
			['bound to an undeclared field: m.a_id → b_id']
		);
		assert.deepStrictEqual(
			census([spec('m', { a_id: declare(bound('b_id')), b_id: Uuid })], {
				exemptions: { 'm.b_id': 'r' }
			}),
			['bound to an undeclared field: m.a_id → b_id']
		);
	});

	test('bound to a bound field', () => {
		assert.deepStrictEqual(
			census([
				spec('m', {
					a_id: declare(bound('b_id')),
					b_id: declare(bound('c_id')),
					c_id: declare(VIEW)
				})
			]),
			['bound to a bound field: m.a_id → b_id — bind to the field that carries the check']
		);
	});

	test('delegated without an override', () => {
		assert.deepStrictEqual(census([spec('m', { x_id: declare(DELEGATED) })]), [
			"delegated without an override: m.x_id — the mounting's predicate decides it, restate its concrete kind in an override"
		]);
	});

	test('an override replaces the declared kind for the gate checks', () => {
		assert.deepStrictEqual(
			census([spec('m', { x_id: declare(DELEGATED) })], {
				overrides: { 'm.x_id': override(ADMIN_ROLE) }
			}),
			[
				"admin:role without an admin role gate: m.x_id — the method's roles are not all admin or keeper; a handler-level gate declares admin:field"
			]
		);
		assert.deepStrictEqual(
			census([spec('m', { a_id: declare(bound('b_id')), b_id: declare(DELEGATED) })], {
				overrides: { 'm.b_id': override(bound('a_id')) }
			}),
			[
				'bound to a bound field: m.a_id → b_id — bind to the field that carries the check',
				'bound to a bound field: m.b_id → a_id — bind to the field that carries the check'
			]
		);
	});
});

describe('stale lines', () => {
	const mounted = [spec('m', { x_id: Uuid })];
	const exemptions = { 'm.x_id': 'r' };

	test('an exemption naming no mounted method', () => {
		assert.deepStrictEqual(census(mounted, { exemptions: { ...exemptions, 'gone.x_id': 'r' } }), [
			'stale exemption: gone.x_id — no such method is mounted'
		]);
	});

	test('an exemption naming no id field', () => {
		assert.deepStrictEqual(census(mounted, { exemptions: { ...exemptions, 'm.y_id': 'r' } }), [
			'stale exemption: m.y_id — m has no id field y_id'
		]);
	});

	test('an override naming no mounted method', () => {
		assert.deepStrictEqual(
			census(mounted, { exemptions, overrides: { 'gone.x_id': override(VIEW) } }),
			['stale override: gone.x_id — no such method is mounted']
		);
	});

	test('an override naming no id field', () => {
		assert.deepStrictEqual(
			census([spec('m', { x_id: declare(VIEW), label: string })], {
				overrides: { 'm.label': override(VIEW) }
			}),
			['stale override: m.label — m has no id field label']
		);
	});

	test('an inherited exemption is stale only where its method is mounted', () => {
		assert.deepStrictEqual(census([], { inherited_exemptions: { 'gone.x_id': 'r' } }), []);
		assert.deepStrictEqual(census(mounted, { inherited_exemptions: { ...exemptions } }), []);
		assert.deepStrictEqual(
			census(mounted, { inherited_exemptions: { ...exemptions, 'm.y_id': 'r' } }),
			['stale exemption: m.y_id — m has no id field y_id']
		);
	});
});

describe('scope and order', () => {
	test('a testing backdoor is skipped', () => {
		assert.strictEqual(ID_ACCESS_CENSUS_SKIPPED_PREFIX, '_testing_');
		assert.deepStrictEqual(
			census([
				spec('_testing_x', {
					x_id: Uuid,
					y_id: declare(bound('y_id')),
					label: meta(string, { id_access: VIEW })
				})
			]),
			[]
		);
	});

	test('table lines, then field lines by key and rule, then stale lines', () => {
		// methods given in reverse order: the key sort, not the spec order, decides
		const specs = [
			spec('z', { a_id: declare(ADMIN_ROLE), b_id: Uuid }),
			spec('m', {
				x_id: declare(bound('x_id')),
				p_id: declare(DELEGATED),
				q_id: declare(VIEW)
			})
		];
		assert.deepStrictEqual(
			census(specs, {
				exemptions: { 'gone.x_id': 'r', 'm.q_id': '', bad: 'r' },
				inherited_exemptions: { 'm.nope': 'r' },
				overrides: { 'm.p_id': override(DELEGATED), 'm.ghost': override(VIEW, '') }
			}),
			[
				'exemption without a reason: m.q_id',
				"malformed exemption key: bad — name it 'method.field'",
				'override to delegated: m.p_id — restate a concrete kind',
				'override without a reason: m.ghost',
				'override restates the declaration: m.p_id — it already declares delegated',
				'exemption on a declared field: m.q_id — it declares view',
				'bound to itself: m.x_id',
				"admin:role without an admin role gate: z.a_id — the method's roles are not all admin or keeper; a handler-level gate declares admin:field",
				'no id access: z.b_id (uuid) — declare an id_access or an exemption with its reason',
				'stale exemption: gone.x_id — no such method is mounted',
				'stale exemption: m.nope — m has no id field nope',
				'stale override: m.ghost — m has no id field ghost'
			]
		);
	});

	test('the assert throws every line under one heading', () => {
		assert.throws(
			() =>
				assert_id_access_census([spec('m', { x_id: Uuid, y_id: Uuid })], {
					exemptions: {},
					overrides: {}
				}),
			'id access census failed:\n  no id access: m.x_id (uuid) — declare an id_access or an exemption with its reason\n  no id access: m.y_id (uuid) — declare an id_access or an exemption with its reason'
		);
	});
});
